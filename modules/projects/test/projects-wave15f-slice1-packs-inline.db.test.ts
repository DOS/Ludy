// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 15F Slice 1 (#7604, Refs #7603):
//   1) projects.custom_field.reorder atomic position updates, duplicate/foreign/archived rejection, RBAC & #2604 private visibility
//   2) projects.task.create optional customFields atomic persistence (text, money, url, select, checkbox), validation & rollback
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBoard,
  ProjectCustomFieldMutateResult,
  ProjectCustomFieldReorderResult,
  ProjectCustomFieldsListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 15F Slice 1: Field Reorder & Create-Time Custom Fields (#7604, Refs #7603)', () => {
  const dbName = `ludy_test_proj_w15f_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w15f-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w15f-s1-app-pw', ludy_worker: 'proj-w15f-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w15f-s1-app-pw';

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

  it('reorders active custom fields atomically, rejects duplicate/foreign/archived IDs, enforces RBAC and #2604 private visibility', async () => {
    const owner = await newPerson('reorder-owner');
    const member = await newPerson('reorder-member');
    const viewer = await newPerson('reorder-viewer');
    const outsider = await newPerson('reorder-outsider');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15F Reorder Org');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Reorder Project',
    });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Foreign Project',
    });

    const { field: fA } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'khach_hang',
      name: 'Khách hàng',
      fieldType: 'text',
    });
    const { field: fB } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'ngan_sach',
      name: 'Ngân sách',
      fieldType: 'money',
    });
    const { field: fC } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'han_nghiem_thu',
      name: 'Hạn nghiệm thu',
      fieldType: 'date',
    });
    const { field: fArchived } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'cu_luu_tru',
      name: 'Trường cũ',
      fieldType: 'text',
    });
    await exec(owner.userId, org.orgId, 'projects.custom_field.archive', { projectId, fieldId: fArchived.id });

    const { field: foreignField } = await exec<ProjectCustomFieldMutateResult>(
      owner.userId,
      org.orgId,
      'projects.custom_field.create',
      {
        projectId: otherProjectId,
        key: 'foreign_key',
        name: 'Foreign Field',
        fieldType: 'text',
      },
    );

    // Non-owner member and viewer are denied (403).
    await expect(
      exec(member.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId,
        fieldIds: [fC.id, fA.id, fB.id],
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      exec(viewer.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId,
        fieldIds: [fC.id, fA.id, fB.id],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Duplicate IDs rejected.
    await expect(
      exec(owner.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId,
        fieldIds: [fA.id, fA.id],
      }),
    ).rejects.toBeTruthy();

    // Foreign project field ID rejected (404).
    await expect(
      exec(owner.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId,
        fieldIds: [fA.id, foreignField.id],
      }),
    ).rejects.toMatchObject({ code: 'CUSTOM_FIELD_NOT_FOUND', status: 404 });

    // Archived field ID rejected (409).
    await expect(
      exec(owner.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId,
        fieldIds: [fA.id, fArchived.id],
      }),
    ).rejects.toMatchObject({ code: 'CUSTOM_FIELD_ARCHIVED', status: 409 });

    // Owner atomically reorders [C, A, B].
    const reordered = await exec<ProjectCustomFieldReorderResult>(owner.userId, org.orgId, 'projects.custom_field.reorder', {
      projectId,
      fieldIds: [fC.id, fA.id, fB.id],
    });
    expect(reordered.projectId).toBe(projectId);
    expect(reordered.fields.map((f) => ({ id: f.id, position: f.position }))).toEqual([
      { id: fC.id, position: 0 },
      { id: fA.id, position: 1 },
      { id: fB.id, position: 2 },
    ]);

    const listed = await query<ProjectCustomFieldsListResult>(owner.userId, org.orgId, 'projects.custom_field.list', {
      projectId,
    });
    expect(listed.fields.map((f) => f.id)).toEqual([fC.id, fA.id, fB.id]);

    // Private project (#2604): outsider cannot see or reorder its custom fields.
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      owner.userId,
      org.orgId,
      'projects.project.create',
      { name: 'Private Reorder Project', visibility: 'private' },
    );
    const { field: privF1 } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: privateProjectId,
      name: 'Secret 1',
      fieldType: 'text',
    });
    const { field: privF2 } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId: privateProjectId,
      name: 'Secret 2',
      fieldType: 'text',
    });

    await expect(
      exec(outsider.userId, org.orgId, 'projects.custom_field.reorder', {
        projectId: privateProjectId,
        fieldIds: [privF2.id, privF1.id],
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('persists typed customFields atomically on projects.task.create, rejects invalid URL/money with rollback, and works when omitted', async () => {
    const owner = await newPerson('create-cf-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 15F Create CF Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Create CF Project',
    });

    const { field: textField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'khach_hang',
      name: 'Khách hàng',
      fieldType: 'text',
    });
    const { field: moneyField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'ngan_sach',
      name: 'Ngân sách',
      fieldType: 'money',
      showOnCard: true,
    });
    const { field: urlField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'link_tai_lieu',
      name: 'Link tài liệu',
      fieldType: 'url',
    });
    const { field: selectField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'kenh_giao_tiep',
      name: 'Kênh giao tiếp',
      fieldType: 'select',
      options: [
        { key: 'zalo', label: 'Zalo', colorToken: 'label-blue' },
        { key: 'email', label: 'Email', colorToken: 'label-teal' },
      ],
    });
    const { field: boolField } = await exec<ProjectCustomFieldMutateResult>(owner.userId, org.orgId, 'projects.custom_field.create', {
      projectId,
      key: 'da_kiem_thu',
      name: 'Đã kiểm thử',
      fieldType: 'checkbox',
    });

    // 1) Create with customFields omitted works cleanly.
    const plain = await exec<{ projectId: string; taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Plain task without custom fields',
      assigneePositionId: null,
    });
    expect(plain.taskId).toBeTruthy();

    // 2) Create with all typed custom fields persists atomically.
    const rich = await exec<{ projectId: string; taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Task with custom fields',
      assigneePositionId: null,
      customFields: [
        { fieldId: textField.id, value: { textValue: 'Công ty Minh Phát' } },
        { fieldId: moneyField.id, value: { numericValue: '15000000.50', currencyCode: 'VND' } },
        { fieldId: urlField.id, value: { textValue: 'https://docs.example.vn/brief' } },
        { fieldId: selectField.id, value: { optionKeys: ['zalo'] } },
        { fieldId: boolField.id, value: { boolValue: true } },
      ],
    });

    const board = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    const createdTask = board.tasks.find((t) => t.id === rich.taskId);
    expect(createdTask).toBeDefined();
    expect(createdTask?.customFields).toEqual([
      expect.objectContaining({ fieldId: textField.id, textValue: 'Công ty Minh Phát' }),
      expect.objectContaining({ fieldId: moneyField.id, numericValue: '15000000.5', currencyCode: 'VND' }),
      expect.objectContaining({ fieldId: urlField.id, textValue: 'https://docs.example.vn/brief' }),
      expect.objectContaining({ fieldId: selectField.id, optionKeys: ['zalo'] }),
      expect.objectContaining({ fieldId: boolField.id, boolValue: true }),
    ]);

    // 3) Invalid javascript: URL rejected with 422 and rolls back task creation atomically.
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.create', {
        projectId,
        title: 'Should roll back on bad URL',
        assigneePositionId: null,
        customFields: [{ fieldId: urlField.id, value: { textValue: 'javascript:alert(1)' } }],
      }),
    ).rejects.toMatchObject({ code: 'CUSTOM_FIELD_VALUE_INVALID', status: 422 });

    // 4) Invalid money string rejected (schema validation / 422) and rolls back.
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.create', {
        projectId,
        title: 'Should roll back on bad money',
        assigneePositionId: null,
        customFields: [{ fieldId: moneyField.id, value: { numericValue: 'not-money', currencyCode: 'VND' } }],
      }),
    ).rejects.toBeTruthy();

    const boardAfter = await query<ProjectBoard>(owner.userId, org.orgId, 'projects.board', { projectId });
    expect(boardAfter.tasks.map((t) => t.id).sort()).toEqual([plain.taskId, rich.taskId].sort());
  });
});
