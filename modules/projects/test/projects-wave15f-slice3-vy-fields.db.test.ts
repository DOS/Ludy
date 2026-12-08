// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Wave 15F Slice 3 (#7606, Refs #7603):
//   1) Authorization BEFORE metering: viewer denied 403 on both ai_schema_source & ai_fill_source;
//      non-manager member denied 403 on ai_schema_source (while permitted on ai_fill_source)
//   2) Archived projects rejected 400 on both source queries
//   3) #2604 private project isolation: non-member denied 404 on both source queries
//   4) ai_fill_source returns ONLY active EMPTY fields (excluding already-filled & archived fields)
//      and bounded recent comments; ai_schema_source returns existing active fields & remainingCapacity
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectCustomFieldMutateResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectCustomFieldAiFillSource,
  type ProjectCustomFieldAiSchemaSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15F Slice 3: @Vy AI Custom Field Source Queries Security & Filtering (#7606)', () => {
  const dbName = `ludy_test_proj_w15f_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15f-s3.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15f-s3-app-pw', ludy_worker: 'proj-w15f-s3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15f-s3-app-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces WRITERS, manager guard, archived check, #2604 private isolation, and empty-only filtering', async () => {
    const owner = await newPerson('owner');
    const member = await newPerson('member');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const org = await createOrg(db, { name: 'Wave 15F S3 Org', slug: `w15f-s3-${randomUUID().slice(0, 8)}`, ownerId: owner.userId });
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const proj = await exec<{ project: { id: string } }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Agency Khách hàng',
      description: 'Theo dõi hợp đồng và bàn giao website.',
      visibility: 'org',
    });
    const projectId = proj.project.id;

    // Create 3 custom fields: 1 filled, 1 empty, 1 archived
    const filledField = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'client_code',
      name: 'Mã khách hàng',
      fieldType: 'text',
    });
    const emptyField = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'contract_value',
      name: 'Giá trị hợp đồng',
      fieldType: 'money',
    });
    const archivedField = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'legacy_tag',
      name: 'Thẻ cũ',
      fieldType: 'text',
    });
    await exec(owner.userId, org.orgId, 'projects.custom_field.archive', {
      projectId,
      fieldId: archivedField.field.id,
    });

    // Create a task with assigneePositionId: null and fill only filledField
    const createdTask = await exec<{ task: { id: string } }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Chốt hợp đồng 25.000.000 VND',
      description: 'Hạn bàn giao 2026-12-30',
      assigneePositionId: null,
    });
    const taskId = createdTask.task.id;

    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId,
      fieldId: filledField.field.id,
      value: { textValue: 'KH-01' },
    });

    // 1. Viewer denied 403 on BOTH source queries
    await expect(
      query(viewer.userId, org.orgId, 'projects.custom_field.ai_schema_source', { projectId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      query(viewer.userId, org.orgId, 'projects.custom_field.ai_fill_source', { projectId, taskId }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Non-manager member denied 403 on ai_schema_source, but permitted on ai_fill_source
    await expect(
      query(member.userId, org.orgId, 'projects.custom_field.ai_schema_source', { projectId }),
    ).rejects.toMatchObject({ status: 403 });

    const memberFillSource = await query<ProjectCustomFieldAiFillSource>(
      member.userId,
      org.orgId,
      'projects.custom_field.ai_fill_source',
      { projectId, taskId },
    );
    expect(memberFillSource.taskId).toBe(taskId);
    expect(memberFillSource.emptyFields.map((f) => f.id)).toEqual([emptyField.field.id]);

    // 3. Owner gets accurate ai_schema_source (2 active fields -> remainingCapacity 13, excludes archived)
    const schemaSource = await query<ProjectCustomFieldAiSchemaSource>(
      owner.userId,
      org.orgId,
      'projects.custom_field.ai_schema_source',
      { projectId },
    );
    expect(schemaSource.projectId).toBe(projectId);
    expect(schemaSource.existingFields).toHaveLength(2);
    expect(schemaSource.remainingCapacity).toBe(13);
    expect(schemaSource.recentTaskTitles).toContain('Chốt hợp đồng 25.000.000 VND');

    // 4. #2604 private project isolation: outsider member denied 404 on both source queries
    const privProj = await exec<{ project: { id: string } }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án nội bộ bí mật',
      visibility: 'private',
    });
    const privTask = await exec<{ task: { id: string } }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: privProj.project.id,
      title: 'Việc bí mật',
      assigneePositionId: null,
    });
    await expect(
      query(outsider.userId, org.orgId, 'projects.custom_field.ai_schema_source', { projectId: privProj.project.id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query(outsider.userId, org.orgId, 'projects.custom_field.ai_fill_source', {
        projectId: privProj.project.id,
        taskId: privTask.task.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Archived project rejected 400 on both source queries
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId });
    await expect(
      query(owner.userId, org.orgId, 'projects.custom_field.ai_schema_source', { projectId }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      query(owner.userId, org.orgId, 'projects.custom_field.ai_fill_source', { projectId, taskId }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
