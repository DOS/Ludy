// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15F Slice 2 (#7605, Refs #7603):
//   1) Exact decimal.js money & number rollups (0.10 + 0.20 = 0.3, multi-currency VND/USD separation, filtered rollups)
//   2) Custom field sorting (sortByCustomFieldId + sortDirection asc/desc) with NULLS LAST on money, date, and text
//   3) #2604 private project isolation and cross-project sortByCustomFieldId fail-safe behavior
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBoard,
  ProjectCustomFieldMutateResult,
  ProjectTaskSetCustomFieldResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15F Slice 2: Custom Field Sort & Exact decimal.js Rollups (#7605)', () => {
  const dbName = `ludy_test_proj_w15f_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15f-s2.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15f-s2-app-pw', ludy_worker: 'proj-w15f-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15f-s2-app-pw';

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

  it('computes exact decimal.js money (per currency) and number rollups and updates on board filters', async () => {
    const owner = await newPerson('rollup-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Rollup Org');
    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Budget Project',
    });

    const { field: budgetField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Budget', fieldType: 'money', showOnCard: true },
    );
    const { field: qtyField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Quantity', fieldType: 'number' },
    );

    const t1 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'USD Task 1',
      priority: 'high',
      assigneePositionId: null,
    });
    const t2 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'USD Task 2',
      priority: 'low',
      assigneePositionId: null,
    });
    const t3 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'VND Task 3',
      priority: 'high',
      assigneePositionId: null,
    });
    const t4 = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Empty Task 4',
      priority: 'low',
      assigneePositionId: null,
    });

    // 0.10 + 0.20 = 0.3 exact (no JS IEEE-754 float drift)
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t1.taskId,
      fieldId: budgetField.id,
      value: { numericValue: '0.10', currencyCode: 'USD' },
    });
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t2.taskId,
      fieldId: budgetField.id,
      value: { numericValue: '0.20', currencyCode: 'USD' },
    });
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t3.taskId,
      fieldId: budgetField.id,
      value: { numericValue: '1500000', currencyCode: 'VND' },
    });

    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t1.taskId,
      fieldId: qtyField.id,
      value: { numericValue: '10' },
    });
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t2.taskId,
      fieldId: qtyField.id,
      value: { numericValue: '20' },
    });
    await exec<ProjectTaskSetCustomFieldResult>(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: t3.taskId,
      fieldId: qtyField.id,
      value: { numericValue: '30' },
    });
    expect(t4.taskId).toBeTruthy();

    const boardAll = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    expect(boardAll.customFieldRollups).toEqual([
      {
        fieldId: budgetField.id,
        fieldName: 'Budget',
        fieldType: 'money',
        currencyCode: 'USD',
        count: 2,
        sum: '0.3',
        avg: '0.15',
      },
      {
        fieldId: budgetField.id,
        fieldName: 'Budget',
        fieldType: 'money',
        currencyCode: 'VND',
        count: 1,
        sum: '1500000',
        avg: '1500000',
      },
      {
        fieldId: qtyField.id,
        fieldName: 'Quantity',
        fieldType: 'number',
        currencyCode: null,
        count: 3,
        sum: '60',
        avg: '20',
      },
    ]);

    // Filtering by priority = high updates rollups to only t1 + t3
    const boardHigh = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      priority: ['high'],
    });
    expect(boardHigh.customFieldRollups).toEqual([
      {
        fieldId: budgetField.id,
        fieldName: 'Budget',
        fieldType: 'money',
        currencyCode: 'USD',
        count: 1,
        sum: '0.1',
        avg: '0.1',
      },
      {
        fieldId: budgetField.id,
        fieldName: 'Budget',
        fieldType: 'money',
        currencyCode: 'VND',
        count: 1,
        sum: '1500000',
        avg: '1500000',
      },
      {
        fieldId: qtyField.id,
        fieldName: 'Quantity',
        fieldType: 'number',
        currencyCode: null,
        count: 2,
        sum: '40',
        avg: '20',
      },
    ]);
  });

  it('sorts board tasks by money, date, and text custom fields asc/desc with deterministic NULLS LAST', async () => {
    const owner = await newPerson('sort-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Sort Org');
    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Sort Project',
    });

    const { field: moneyField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Deal Value', fieldType: 'money' },
    );
    const { field: dateField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Sign Date', fieldType: 'date' },
    );
    const { field: textField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId, name: 'Client Name', fieldType: 'text' },
    );

    const tA = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Task A',
      assigneePositionId: null,
    });
    const tB = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Task B',
      assigneePositionId: null,
    });
    const tC = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Task C (null)',
      assigneePositionId: null,
    });

    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tA.taskId,
      fieldId: moneyField.id,
      value: { numericValue: '500', currencyCode: 'VND' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tB.taskId,
      fieldId: moneyField.id,
      value: { numericValue: '100', currencyCode: 'VND' },
    });

    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tA.taskId,
      fieldId: dateField.id,
      value: { dateValue: '2026-12-20' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tB.taskId,
      fieldId: dateField.id,
      value: { dateValue: '2026-12-05' },
    });

    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tA.taskId,
      fieldId: textField.id,
      value: { textValue: 'zeta' },
    });
    await exec(owner.userId, org.orgId, 'projects.task.set_custom_field', {
      projectId,
      taskId: tB.taskId,
      fieldId: textField.id,
      value: { textValue: 'Alpha' },
    });

    // Money ASC / DESC (null always last)
    const moneyAsc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: moneyField.id,
      sortDirection: 'asc',
    });
    expect(moneyAsc.tasks.map((t) => t.id)).toEqual([tB.taskId, tA.taskId, tC.taskId]);

    const moneyDesc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: moneyField.id,
      sortDirection: 'desc',
    });
    expect(moneyDesc.tasks.map((t) => t.id)).toEqual([tA.taskId, tB.taskId, tC.taskId]);

    // Date ASC / DESC (null always last)
    const dateAsc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: dateField.id,
      sortDirection: 'asc',
    });
    expect(dateAsc.tasks.map((t) => t.id)).toEqual([tB.taskId, tA.taskId, tC.taskId]);

    const dateDesc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: dateField.id,
      sortDirection: 'desc',
    });
    expect(dateDesc.tasks.map((t) => t.id)).toEqual([tA.taskId, tB.taskId, tC.taskId]);

    // Text case-insensitive ASC / DESC (null always last)
    const textAsc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: textField.id,
      sortDirection: 'asc',
    });
    expect(textAsc.tasks.map((t) => t.id)).toEqual([tB.taskId, tA.taskId, tC.taskId]);

    const textDesc = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', {
      projectId,
      sortByCustomFieldId: textField.id,
      sortDirection: 'desc',
    });
    expect(textDesc.tasks.map((t) => t.id)).toEqual([tA.taskId, tB.taskId, tC.taskId]);
  });

  it('preserves #2604 private project isolation and ignores cross-project sortByCustomFieldId', async () => {
    const owner = await newPerson('priv-owner');
    const outsider = await newPerson('priv-outsider');
    const org = await createOrg(rt, asUser(owner.userId), 'Private Isolation Org');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      owner.userId,
      org.orgId,
      'projects.project.create',
      { name: 'Secret Project', visibility: 'private' },
    );
    const { projectId: publicProjectId } = await exec<{ projectId: string }>(
      owner.userId,
      org.orgId,
      'projects.project.create',
      { name: 'Public Project', visibility: 'org' },
    );

    const { field: secretField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      { projectId: privateProjectId, name: 'Secret Cost', fieldType: 'money' },
    );

    // Non-member cannot read private project board even with sortByCustomFieldId
    await expect(
      query<ProjectBoard>(outsider.userId, org.orgId, 'projects.board', {
        projectId: privateProjectId,
        sortByCustomFieldId: secretField.id,
        sortDirection: 'desc',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Passing private project's fieldId into public project board is safely ignored with empty rollups
    const pubBoard = await query<ProjectBoard>(outsider.userId, org.orgId, 'projects.board', {
      projectId: publicProjectId,
      sortByCustomFieldId: secretField.id,
      sortDirection: 'desc',
    });
    expect(pubBoard.customFieldRollups).toEqual([]);
  });
});
