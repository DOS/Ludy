// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 13 Slice 2 (#6620, Refs #6617, ADR-0066 D-2):
//   1) Custom field definitions CRUD (all 8 types), 15 active field cap, archive frees slot, options bounds & RBAC
//   2) Typed values (money NUMERIC(18,4) decimal strings + @ludy/l10n-vn, safe http/https URL rejection, options),
//      Saved Views filters.customFields & cross-project validation, atomic bulk_update with TASK_CHECKED_OUT & le_scope
//   3) #2604 private project isolation + Client Portal fail-closed show_in_portal isolation (portal_link_open / portal_link_view)
//   4) Offboarding export, PDPL find/erase (name, options, text_value, saved view filters.customFields), org_purge
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  zProjectPortalPublicView,
  type ProjectBoard,
  type ProjectCustomField,
  type ProjectCustomFieldArchiveResult,
  type ProjectCustomFieldMutateResult,
  type ProjectCustomFieldsListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectSavedViewListResult,
  type ProjectSavedViewSaveResult,
  type ProjectTaskBulkUpdateResult,
  type ProjectTaskSetCustomFieldResult,
} from '@ludy/kernel-contract';
import { defineCommand, Runtime, sha256Hex, type AgentActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 13 Slice 2: Custom Fields (#6620, Refs #6617)', () => {
  const dbName = `ludy_test_proj_w13_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w13-s2.test`;
    const userId = await upsertIdentity(db, { issuer: 'crove-auth', subject: randomUUID(), email, name: `User ${tag}` });
    return { email, userId };
  }

  async function inviteAndAccept(ownerId: string, orgId: string, email: string, userId: string, role: 'admin' | 'member' | 'viewer') {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(userId) });
  }

  async function seedAgentAndRun(orgId: string, createdBy: string): Promise<{ positionId: string; runId: string; actor: AgentActor }> {
    const agentId = randomUUID();
    const positionId = randomUUID();
    const runId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, 'org_chart', 'R1', 'active', $4)`,
        [orgId, agentId, `Agent-${agentId.slice(0, 8)}`, createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, le_scope, status)
         VALUES ($1, $2, 'Vai trò AI', 'finance', 'finance.chief_accountant', $3, ARRAY['*']::text[], 'active')`,
        [orgId, positionId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
    });
    return { positionId, runId, actor: { type: 'agent', agentId, runId } };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w13-s2-app-pw', ludy_worker: 'proj-w13-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w13-s2-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w13-s2-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    const testOrgPurgeCommand = defineCommand({
      name: 'kernel.org.purge',
      input: z.strictObject({ minDays: z.number().int() }),
      risk: 'R3',
      sideEffect: 'irreversible',
      access: 'system',
      handler: async (ctx, input): Promise<{ outcome: string }> => {
        const { rows } = await sql<{ outcome: string }>`
          SELECT outcome FROM ludy_kernel.org_purge(${input.minDays}::int)`.execute(ctx.trx);
        return { outcome: rows[0]?.outcome ?? '' };
      },
    });

    workerRt = new Runtime(createDb(workerPool), { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands, testOrgPurgeCommand],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces 15-field active cap, archive freeing slots, 8 field types, owner-only schema RBAC, and agent denial', async () => {
    const owner = await newPerson('cf-owner');
    const admin = await newPerson('cf-admin');
    const member = await newPerson('cf-member');
    const viewer = await newPerson('cf-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Custom Fields Cap Org');
    await inviteAndAccept(owner.userId, org.orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Cap Project',
    });

    // Plain member & viewer cannot define custom fields; admin & owner can.
    await expect(
      exec(member.userId, org.orgId, 'projects.custom_field.create', {
        projectId,
        name: 'Member Denied',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(viewer.userId, org.orgId, 'projects.custom_field.create', {
        projectId,
        name: 'Viewer Denied',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ status: 403 });

    const created: ProjectCustomField[] = [];
    const specs: Array<{ name: string; fieldType: ProjectCustomField['fieldType']; options?: ProjectCustomField['options'] }> = [
      { name: 'Budget', fieldType: 'money' },
      { name: 'Units', fieldType: 'number' },
      { name: 'Due Target', fieldType: 'date' },
      { name: 'Figma Link', fieldType: 'url' },
      { name: 'Client Signoff', fieldType: 'checkbox' },
      {
        name: 'Stage',
        fieldType: 'select',
        options: [
          { key: 'draft', label: 'Draft', colorToken: 'neutral' },
          { key: 'ready', label: 'Ready', colorToken: 'success' },
        ],
      },
      {
        name: 'Channels',
        fieldType: 'multi_select',
        options: [
          { key: 'web', label: 'Web', colorToken: 'label-blue' },
          { key: 'mobile', label: 'Mobile', colorToken: 'label-green' },
        ],
      },
      { name: 'Summary Text', fieldType: 'text' },
    ];
    for (let i = specs.length; i < PROJECT_CUSTOM_FIELDS_MAX; i += 1) {
      specs.push({ name: `Extra ${i + 1}`, fieldType: 'text' });
    }

    for (const [idx, spec] of specs.entries()) {
      const actorId = idx % 2 === 0 ? owner.userId : admin.userId;
      const res = await exec<ProjectCustomFieldMutateResult>(actorId, org.orgId, 'projects.custom_field.create', {
        projectId,
        name: spec.name,
        fieldType: spec.fieldType,
        ...(spec.options ? { options: spec.options } : {}),
      });
      created.push(res.field);
      expect(res.field.showOnCard).toBe(false);
      expect(res.field.showInPortal).toBe(false);
    }

    // 16th active field rejected deterministically
    await expect(
      exec(owner.userId, org.orgId, 'projects.custom_field.create', {
        projectId,
        name: 'Overflow 16',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CUSTOM_FIELDS_MAX', status: 409 });

    // Archive 1 field -> frees a slot -> 15th slot can be used by a new field
    const targetField = created[14]!;
    const archivedRes = await exec<ProjectCustomFieldArchiveResult>(admin.userId, org.orgId, 'projects.custom_field.archive', {
      projectId,
      fieldId: targetField.id,
    });
    expect(archivedRes.field.archivedAt).not.toBeNull();

    const activeList = await query<ProjectCustomFieldsListResult>(member.userId, org.orgId, 'projects.custom_field.list', {
      projectId,
    });
    expect(activeList.activeCount).toBe(14);
    expect(activeList.fields).toHaveLength(14);

    const allList = await query<ProjectCustomFieldsListResult>(member.userId, org.orgId, 'projects.custom_field.list', {
      projectId,
      includeArchived: true,
    });
    expect(allList.fields).toHaveLength(15);

    const replacement = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      name: 'Replacement 15',
      fieldType: 'text',
      showOnCard: true,
    });
    expect(replacement.field.showOnCard).toBe(true);

    // Unarchiving while back at 15 rejects cleanly
    await expect(
      exec(owner.userId, org.orgId, 'projects.custom_field.update', {
        projectId,
        fieldId: targetField.id,
        unarchive: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CUSTOM_FIELDS_MAX', status: 409 });

    // Agent actor blocked from custom fields & task field values by RLS / USER_OR_SYSTEM_ONLY_READ_TABLES
    const { actor: agentActor } = await seedAgentAndRun(org.orgId, owner.userId);
    await expect(
      rt.query('projects.custom_field.list', { projectId }, { actor: agentActor, orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('validates money decimal strings & safe http/https URLs, filters saved views, and enforces atomic bulk_update with checkedOut & le_scope', async () => {
    const owner = await newPerson('val-owner');
    const leMember = await newPerson('val-le');
    const org = await createOrg(rt, asUser(owner.userId), 'Custom Field Values Org');
    await inviteAndAccept(owner.userId, org.orgId, leMember.email, leMember.userId, 'member');

    let leA = '';
    let leB = '';
    let t1 = '';
    let t2 = '';
    let tHiddenLeB = '';
    await withAdmin(async (c) => {
      leA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch A', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      leB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch B', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, leMember.userId, leA, owner.userId],
      );
      t1 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Task Money 1', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, leA],
        )
      ).rows[0]?.id as string;
      t2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Task Money 2', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, leA],
        )
      ).rows[0]?.id as string;
      tHiddenLeB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
           VALUES ($1, 'Hidden Branch B Task', 'human', 'user', $2, 'todo') RETURNING id`,
          [org.orgId, leB],
        )
      ).rows[0]?.id as string;
    });

    const { projectId: projA } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Project A',
    });
    const { projectId: projB } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Project B',
    });

    const { field: budgetField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: projA,
      name: 'Budget',
      fieldType: 'money',
      showOnCard: true,
    });
    const { field: urlField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: projA,
      name: 'Design Spec',
      fieldType: 'url',
    });
    const { field: stageField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: projA,
      name: 'Stage',
      fieldType: 'select',
      options: [
        { key: 'design', label: 'Design', colorToken: 'label-blue' },
        { key: 'qa', label: 'QA', colorToken: 'label-green' },
      ],
    });
    const { field: otherProjField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: projB,
      name: 'Foreign Field',
      fieldType: 'text',
    });

    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: projA, taskId: t1 });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: projA, taskId: t2 });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: projA, taskId: tHiddenLeB });

    // Reject javascript: and data: URLs strictly
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
        projectId: projA,
        taskId: t1,
        fieldId: urlField.id,
        value: { textValue: 'javascript:alert(1)' },
      }),
    ).rejects.toMatchObject({ code: 'CUSTOM_FIELD_VALUE_INVALID', status: 422 });

    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
        projectId: projA,
        taskId: t1,
        fieldId: urlField.id,
        value: { textValue: 'data:text/html,<script>alert(1)</script>' },
      }),
    ).rejects.toMatchObject({ code: 'CUSTOM_FIELD_VALUE_INVALID', status: 422 });

    const validUrl = await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: projA,
      taskId: t1,
      fieldId: urlField.id,
      value: { textValue: 'https://ludy.vn/specs/123' },
    });
    expect(validUrl.value?.textValue).toBe('https://ludy.vn/specs/123');

    // Money stores NUMERIC(18,4) canonical decimal string via @ludy/l10n-vn
    const setMoney1 = await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: projA,
      taskId: t1,
      fieldId: budgetField.id,
      value: { numericValue: '1500000.2500', currencyCode: 'VND' },
    });
    expect(setMoney1.value?.numericValue).toBe('1500000.25');
    expect(setMoney1.value?.currencyCode).toBe('VND');

    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: projA,
      taskId: t2,
      fieldId: budgetField.id,
      value: { numericValue: '500000', currencyCode: 'VND' },
    });
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: projA,
      taskId: t1,
      fieldId: stageField.id,
      value: { optionKeys: ['design'] },
    });

    // Cross-project customFields filter in saved view rejected (422 SAVED_VIEW_INVALID)
    await expect(
      exec(owner.userId, org.orgId, 'projects.saved_view.save', {
        projectId: projA,
        name: 'Cross Project Custom Filter',
        filters: { customFields: [{ fieldId: otherProjField.id, op: 'is_not_empty' }] },
      }),
    ).rejects.toMatchObject({ code: 'SAVED_VIEW_INVALID', status: 422 });

    // Save valid Saved View with filters.customFields (budget >= 1000000 AND stage in ['design'])
    const saved = await exec<ProjectSavedViewSaveResult>(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: projA,
      name: 'High Budget Design',
      viewMode: 'list',
      filters: {
        customFields: [
          { fieldId: budgetField.id, op: 'gte', value: '1000000' },
          { fieldId: stageField.id, op: 'in', value: ['design'] },
        ],
      },
      shared: true,
    });
    expect(saved.view.filters.customFields).toHaveLength(2);

    const viewList = await query<ProjectSavedViewListResult>(owner.userId, org.orgId, 'projects.saved_view.list', {
      projectId: projA,
    });
    expect(viewList.views.find((v) => v.id === saved.viewId)?.filters.customFields).toHaveLength(2);

    const filteredBoard = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId: projA,
      customFields: saved.view.filters.customFields,
    });
    expect(filteredBoard.tasks.map((t) => t.id)).toEqual([t1]);

    // Check bulk_update with checkedOut task rolls back ALL custom field writes cleanly
    const { runId } = await seedAgentAndRun(org.orgId, owner.userId);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task SET checkout_run_id = $1, lock_expires_at = now() + interval '1 hour' WHERE org_id = $2 AND id = $3`,
        [runId, org.orgId, t2],
      );
    });

    await expect(
      exec(owner.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: projA,
        taskIds: [t1, t2],
        customFieldUpdates: [{ fieldId: budgetField.id, value: { numericValue: '9999999', currencyCode: 'USD' } }],
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT', status: 409 });

    const afterRollback = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: projA });
    const t1Money = afterRollback.tasks.find((t) => t.id === t1)?.customFields?.find((f) => f.fieldId === budgetField.id);
    expect(t1Money?.numericValue).toBe('1500000.25');

    // Release checkout on t2 and verify le_scope denies partial batch touching LE-B task
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.task SET checkout_run_id = NULL, lock_expires_at = NULL WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        t2,
      ]);
    });

    await expect(
      exec(leMember.userId, org.orgId, 'projects.task.bulk_update', {
        projectId: projA,
        taskIds: [t1, tHiddenLeB],
        customFieldUpdates: [{ fieldId: budgetField.id, value: { numericValue: '777777', currencyCode: 'VND' } }],
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });

    // Happy-path atomic bulk update across t1 & t2
    const bulkRes = await exec<ProjectTaskBulkUpdateResult>(owner.userId, org.orgId, 'projects.task.bulk_update', {
      projectId: projA,
      taskIds: [t1, t2],
      customFieldUpdates: [{ fieldId: budgetField.id, value: { numericValue: '3000000', currencyCode: 'VND' } }],
    });
    expect(bulkRes.updatedCount).toBe(2);

    const afterBulk = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId: projA });
    for (const id of [t1, t2]) {
      const cf = afterBulk.tasks.find((t) => t.id === id)?.customFields?.find((f) => f.fieldId === budgetField.id);
      expect(cf?.numericValue).toBe('3000000');
    }
  });

  it('enforces #2604 private project isolation and Client Portal fail-closed show_in_portal filtering', async () => {
    const owner = await newPerson('priv-owner');
    const invitedMember = await newPerson('priv-in');
    const uninvitedMember = await newPerson('priv-out');
    const org = await createOrg(rt, asUser(owner.userId), 'Portal & Privacy Org');
    await inviteAndAccept(owner.userId, org.orgId, invitedMember.email, invitedMember.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, uninvitedMember.email, uninvitedMember.userId, 'member');

    // Private project owned by invitedMember
    const { projectId: privProj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Secret Client Deal',
      visibility: 'private',
      ownerUserId: invitedMember.userId,
    });
    const { field: secretField } = await exec<ProjectCustomFieldMutateResult>(invitedMember.userId, org.orgId, 'projects.custom_field.create', {
      projectId: privProj,
      name: 'Secret Margin',
      fieldType: 'text',
    });
    const { taskId: privTask } = await exec<{ taskId: string }>(invitedMember.userId, org.orgId, 'projects.task.create', {
      projectId: privProj,
      title: 'Private Deliverable',
      assigneePositionId: null,
    });
    await exec(invitedMember.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: privProj,
      taskId: privTask,
      fieldId: secretField.id,
      value: { textValue: 'CONFIDENTIAL-42' },
    });

    // Uninvited member cannot list custom fields or mutate values on private project
    await expect(
      query(uninvitedMember.userId, org.orgId, 'projects.custom_field.list', { projectId: privProj }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      exec(uninvitedMember.userId, org.orgId, 'projects.task.set_custom_field', {
        projectId: privProj,
        taskId: privTask,
        fieldId: secretField.id,
        value: { textValue: 'TAMPER' },
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Org project for Client Portal fail-closed check
    const { projectId: pubProj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Public Client Delivery',
    });
    const { field: hiddenPortalField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: pubProj,
      name: 'Internal Cost Margin',
      fieldType: 'money',
      showInPortal: false,
    });
    const { field: visiblePortalMoney } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: pubProj,
      name: 'Quoted Milestone Fee',
      fieldType: 'money',
      showInPortal: true,
    });
    const { field: visiblePortalUrl } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: pubProj,
      name: 'Deliverable Preview',
      fieldType: 'url',
      showInPortal: true,
    });

    const { taskId: portalTask } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: pubProj,
      title: 'Homepage Handover',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: pubProj,
      taskId: portalTask,
      fieldId: hiddenPortalField.id,
      value: { numericValue: '45000000', currencyCode: 'VND' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: pubProj,
      taskId: portalTask,
      fieldId: visiblePortalMoney.id,
      value: { numericValue: '120000000', currencyCode: 'VND' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: pubProj,
      taskId: portalTask,
      fieldId: visiblePortalUrl.id,
      value: { textValue: 'https://ludy.vn/preview/homepage' },
    });

    const portalToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(portalToken);
    const createdPortal = await exec<ProjectPortalLinkMutateResult>(owner.userId, org.orgId, 'projects.portal.link.create', {
      projectId: pubProj,
      label: 'Client Portal Q4',
      expiresInDays: 14,
      tokenHash,
    });
    await exec(owner.userId, org.orgId, 'projects.portal.task.add', {
      portalLinkId: createdPortal.link.id,
      taskId: portalTask,
    });

    const { rows: portalRows } = await appPool!.query<{ page: unknown }>(
      `SELECT page FROM ludy_projects.portal_link_view($1)`,
      [tokenHash],
    );
    const parsed = zProjectPortalPublicView.parse(portalRows[0]?.page);
    expect(parsed.requiresEmailOtp).toBe(false);
    if (!parsed.requiresEmailOtp) {
      expect(parsed.tasks).toHaveLength(1);
      const item = parsed.tasks[0]!;
      expect(item.customFields).toHaveLength(2);
      const serialized = JSON.stringify(parsed);
      expect(serialized).toContain('Quoted Milestone Fee');
      expect(serialized).toContain('120000000');
      expect(serialized).toContain('Deliverable Preview');
      expect(serialized).toContain('https://ludy.vn/preview/homepage');
      // Fail-closed: show_in_portal = false internal field NEVER leaks
      expect(serialized).not.toContain('Internal Cost Margin');
      expect(serialized).not.toContain('45000000');
    }

    // Turning showInPortal off immediately hides the field on next portal read
    await exec(owner.userId, org.orgId, 'projects.custom_field.update', {
      projectId: pubProj,
      fieldId: visiblePortalMoney.id,
      showInPortal: false,
    });
    const { rows: afterToggle } = await appPool!.query<{ page: unknown }>(
      `SELECT page FROM ludy_projects.portal_link_open($1, NULL::text)`,
      [tokenHash],
    );
    const parsedAfter = zProjectPortalPublicView.parse(afterToggle[0]?.page);
    if (!parsedAfter.requiresEmailOtp) {
      expect(parsedAfter.tasks[0]?.customFields?.map((f) => f.name)).toEqual(['Deliverable Preview']);
    }
  });

  it('covers offboarding export, PDPL find/erase on custom fields, options, values, and org_purge', async () => {
    const owner = await newPerson('pdpl-cf-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'PDPL Custom Fields Org');
    const { projectId: proj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'PDPL Project',
    });

    const { field: piiField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: proj,
      name: 'Contact alice@pdpl.test',
      fieldType: 'select',
      options: [{ key: 'alice_opt', label: 'Owner alice@pdpl.test', colorToken: 'primary' }],
    });
    const { field: textField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: proj,
      name: 'Client Note',
      fieldType: 'text',
    });

    const { taskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: proj,
      title: 'PDPL Task',
      assigneePositionId: null,
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId: proj,
      taskId,
      fieldId: textField.id,
      value: { textValue: 'Ask alice@pdpl.test for signoff' },
    });
    await exec(owner.userId, org.orgId, 'projects.saved_view.save', {
      projectId: proj,
      name: 'Filter Alice',
      filters: { customFields: [{ fieldId: textField.id, op: 'contains', value: 'alice@pdpl.test' }] },
      shared: true,
    });

    // Export covers both tables
    const fieldLines: string[] = [];
    const valueLines: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_custom_field' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        fieldLines.push(...(batch as ExportBatch).lines);
      },
    );
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_task_field_value' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        valueLines.push(...(batch as ExportBatch).lines);
      },
    );
    expect(fieldLines.join('\n')).toContain(piiField.id);
    expect(valueLines.join('\n')).toContain('Ask alice@pdpl.test for signoff');

    // PDPL find discovers name, options, text_value, and saved_view.filters
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'alice@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_custom_field.name',
        'ludy_projects.project_custom_field.options',
        'ludy_projects.project_task_field_value.text_value',
        'ludy_projects.project_saved_view.filters',
      ]),
    );

    // PDPL erase redacts all matches cleanly
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'alice@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const fRow = await c.query<{ name: string; options: string }>(
        `SELECT name, options::text AS options FROM ludy_projects.project_custom_field WHERE org_id = $1 AND id = $2`,
        [org.orgId, piiField.id],
      );
      expect(fRow.rows[0]?.name).not.toContain('alice@pdpl.test');
      expect(fRow.rows[0]?.options).not.toContain('alice@pdpl.test');

      const vRow = await c.query<{ text_value: string }>(
        `SELECT text_value FROM ludy_projects.project_task_field_value WHERE org_id = $1 AND field_id = $2`,
        [org.orgId, textField.id],
      );
      expect(vRow.rows[0]?.text_value).not.toContain('alice@pdpl.test');

      const svRow = await c.query<{ filters: string }>(
        `SELECT filters::text AS filters FROM ludy_projects.project_saved_view WHERE org_id = $1 AND project_id = $2`,
        [org.orgId, proj],
      );
      expect(svRow.rows[0]?.filters).not.toContain('alice@pdpl.test');
    });

    // org_purge cleanly removes project_task_field_value -> project_custom_field -> project
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [org.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [org.orgId, new Date(Date.now() - 40 * dayMs), owner.userId, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
    });

    const purgeRes = await workerRt.execute<{ outcome: string }>(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'operator' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(purgeRes.outcome).toBe('ok');

    await withAdmin(async (c) => {
      const cfCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_custom_field WHERE org_id = $1`,
        [org.orgId],
      );
      const valCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_task_field_value WHERE org_id = $1`,
        [org.orgId],
      );
      expect(cfCnt.rows[0]?.n).toBe(0);
      expect(valCnt.rows[0]?.n).toBe(0);
    });
  });
});
