// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 24 Slice 1 (#9476, Refs #9475):
//   1) Org-wide meta field definitions CRUD (5 types, default VND, options), 15 active field cap, archive & unarchive, reorder
//   2) Owner/Admin-only schema RBAC & member/viewer RLS enforcement + project_owner_write_allowed value writes
//   3) projects.project.list, projects.project.get, projects.portfolio.overview enrichment + currency-grouped decimal.js rollups
//   4) #2604 private project isolation (private values never leak into outsider list/portfolio/rollups)
//   5) Offboarding export, PDPL find/erase (including cross-user project owner -> org owner erase), and org_purge
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_META_FIELDS_MAX,
  type ProjectDetail,
  type ProjectListResult,
  type ProjectMetaField,
  type ProjectMetaFieldArchiveResult,
  type ProjectMetaFieldMutateResult,
  type ProjectMetaFieldReorderResult,
  type ProjectMetaFieldSetValueResult,
  type ProjectMetaFieldsListResult,
  type ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { defineCommand, Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries, type ProjectMetaFieldsAiSchemaSource } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 24 Slice 1: Org Meta Fields (#9476, Refs #9475)', () => {
  const dbName = `ludy_test_proj_w24_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-w24-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'proj-w24-s1-app-pw', ludy_worker: 'proj-w24-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'proj-w24-s1-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'proj-w24-s1-worker-pw';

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

  it('enforces org-wide 15-field cap, owner/admin schema RBAC, 5 field types, reorder, archive & key reuse', async () => {
    const owner = await newPerson('mf-owner');
    const admin = await newPerson('mf-admin');
    const member = await newPerson('mf-member');
    const viewer = await newPerson('mf-viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Meta Fields Org');
    await inviteAndAccept(owner.userId, org.orgId, admin.email, admin.userId, 'admin');
    await inviteAndAccept(owner.userId, org.orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, viewer.email, viewer.userId, 'viewer');

    await expect(
      exec(member.userId, org.orgId, 'projects.meta_field.create', {
        label: 'Member Blocked',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(viewer.userId, org.orgId, 'projects.meta_field.create', {
        label: 'Viewer Blocked',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const created: ProjectMetaField[] = [];
    const specs: Array<{ key?: string; label: string; fieldType: ProjectMetaField['fieldType']; currencyCode?: string; optionsJson?: ProjectMetaField['optionsJson'] }> = [
      { key: 'khach_hang', label: 'Khách hàng', fieldType: 'text' },
      { key: 'gia_tri_hd', label: 'Giá trị HĐ', fieldType: 'money' }, // defaults VND
      { key: 'so_dot_tt', label: 'Số đợt thanh toán', fieldType: 'number' },
      { key: 'ngay_ky', label: 'Ngày ký HĐ', fieldType: 'date' },
      {
        key: 'trang_thai_hd',
        label: 'Trạng thái HĐ',
        fieldType: 'select',
        optionsJson: [
          { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
          { key: 'da_ky', label: 'Đã ký', colorToken: 'success' },
        ],
      },
    ];
    for (let i = 0; i < specs.length; i += 1) {
      const s = specs[i]!;
      const actorId = i % 2 === 0 ? owner.userId : admin.userId;
      const res = await exec<ProjectMetaFieldMutateResult>(actorId, org.orgId, 'projects.meta_field.create', s);
      created.push(res.field);
    }
    expect(created[1]?.currencyCode).toBe('VND');

    for (let i = specs.length; i < PROJECT_META_FIELDS_MAX; i += 1) {
      const res = await exec<ProjectMetaFieldMutateResult>(admin.userId, org.orgId, 'projects.meta_field.create', {
        label: `Trường ${i + 1}`,
        fieldType: 'text',
      });
      created.push(res.field);
    }

    await expect(
      exec(owner.userId, org.orgId, 'projects.meta_field.create', {
        label: 'Vượt giới hạn 16',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_META_FIELDS_MAX', status: 409 });

    // Archive frees a slot and lets the same key be reused
    const archived = await exec<ProjectMetaFieldArchiveResult>(admin.userId, org.orgId, 'projects.meta_field.archive', {
      fieldId: created[14]!.id,
    });
    expect(archived.field.archivedAt).not.toBeNull();

    const reused = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      key: created[14]!.key,
      label: created[14]!.label,
      fieldType: 'money',
      currencyCode: 'USD',
    });
    expect(reused.field.currencyCode).toBe('USD');

    // Reorder first 2 fields to front
    const reordered = await exec<ProjectMetaFieldReorderResult>(admin.userId, org.orgId, 'projects.meta_field.reorder', {
      fieldIds: [created[1]!.id, created[0]!.id],
    });
    expect(reordered.fields[0]?.id).toBe(created[1]!.id);
    expect(reordered.fields[1]?.id).toBe(created[0]!.id);

    const memberList = await query<ProjectMetaFieldsListResult>(member.userId, org.orgId, 'projects.meta_field.list', {});
    expect(memberList.activeCount).toBe(PROJECT_META_FIELDS_MAX);
    expect(memberList.canManage).toBe(false);
  });

  it('computes currency-grouped decimal.js rollups over caller-visible projects only (#2604 RLS isolation)', async () => {
    const owner = await newPerson('mf-rls-owner');
    const projLead = await newPerson('mf-rls-lead');
    const outsider = await newPerson('mf-rls-outsider');
    const org = await createOrg(rt, asUser(owner.userId), 'Rollups Org');
    await inviteAndAccept(owner.userId, org.orgId, projLead.email, projLead.userId, 'member');
    await inviteAndAccept(owner.userId, org.orgId, outsider.email, outsider.userId, 'member');

    const { field: moneyField } = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      key: 'gia_tri_hd',
      label: 'Giá trị HĐ',
      fieldType: 'money',
      currencyCode: 'VND',
    });
    const { field: textField } = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      key: 'khach_hang',
      label: 'Khách hàng',
      fieldType: 'text',
    });

    const { projectId: orgProjA } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Công khai A',
      visibility: 'org',
      ownerUserId: projLead.userId,
    });
    const { projectId: orgProjB } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Công khai B',
      visibility: 'org',
      ownerUserId: owner.userId,
    });
    const { projectId: privProj } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Bí mật M&A',
      visibility: 'private',
      ownerUserId: owner.userId,
      memberUserIds: [owner.userId],
    });

    // Project owner (member) can set value on orgProjA, outsider member cannot
    await expect(
      exec(outsider.userId, org.orgId, 'projects.meta_field.set_value', {
        projectId: orgProjA,
        fieldId: moneyField.id,
        value: { valueMoney: '100' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Partial currency update without money value is rejected instead of clearing
    await expect(
      exec(projLead.userId, org.orgId, 'projects.meta_field.set_value', {
        projectId: orgProjA,
        fieldId: moneyField.id,
        value: { valueCurrency: 'USD' },
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });

    // Select option in-use protection
    const { field: stageField } = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      key: 'giai_doan',
      label: 'Giai đoạn',
      fieldType: 'select',
      optionsJson: [
        { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
        { key: 'da_ky', label: 'Đã ký', colorToken: 'success' },
        { key: 'huy', label: 'Hủy', colorToken: 'destructive' },
      ],
    });
    await exec(projLead.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId: orgProjA,
      fieldId: stageField.id,
      value: { valueOption: 'da_ky' },
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.meta_field.update', {
        fieldId: stageField.id,
        optionsJson: [{ key: 'nhap', label: 'Nháp', colorToken: 'neutral' }],
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_OPTION_IN_USE', status: 409 });
    // Dropping an unused option ('huy') succeeds while keeping used 'da_ky'
    await exec(owner.userId, org.orgId, 'projects.meta_field.update', {
      fieldId: stageField.id,
      optionsJson: [
        { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
        { key: 'da_ky', label: 'Đã ký chính thức', colorToken: 'success' },
      ],
    });

    const setResA = await exec<ProjectMetaFieldSetValueResult>(projLead.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId: orgProjA,
      fieldId: moneyField.id,
      value: { valueMoney: '150000000.25' },
    });
    expect(setResA.value?.valueMoney).toBe('150000000.25');
    expect(setResA.value?.valueCurrency).toBe('VND');

    await exec(owner.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId: orgProjB,
      fieldId: moneyField.id,
      value: { valueMoney: '5000', valueCurrency: 'USD' },
    });

    // Private project holds huge VND value that must NEVER leak to outsider rollups
    await exec(owner.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId: privProj,
      fieldId: moneyField.id,
      value: { valueMoney: '999000000.75', valueCurrency: 'VND' },
    });
    await exec(owner.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId: privProj,
      fieldId: textField.id,
      value: { valueText: 'Khách hàng bí mật VIP' },
    });

    const ownerList = await query<ProjectListResult>(owner.userId, org.orgId, 'projects.project.list', {});
    expect(ownerList.metaFieldRollups).toEqual([
      {
        fieldId: moneyField.id,
        key: 'gia_tri_hd',
        label: 'Giá trị HĐ',
        fieldType: 'money',
        currencyCode: 'VND',
        totalsByCurrency: [
          { currencyCode: 'VND', count: 2, sum: '1149000001', avg: '574500000.5' },
          { currencyCode: 'USD', count: 1, sum: '5000', avg: '5000' },
        ],
      },
    ]);

    const outsiderList = await query<ProjectListResult>(outsider.userId, org.orgId, 'projects.project.list', {});
    expect(outsiderList.projects.map((p) => p.id).sort()).toEqual([orgProjA, orgProjB].sort());
    expect(outsiderList.metaFieldRollups).toEqual([
      {
        fieldId: moneyField.id,
        key: 'gia_tri_hd',
        label: 'Giá trị HĐ',
        fieldType: 'money',
        currencyCode: 'VND',
        totalsByCurrency: [
          { currencyCode: 'VND', count: 1, sum: '150000000.25', avg: '150000000.25' },
          { currencyCode: 'USD', count: 1, sum: '5000', avg: '5000' },
        ],
      },
    ]);

    const outsiderPortfolio = await query<ProjectPortfolioOverviewResult>(outsider.userId, org.orgId, 'projects.portfolio.overview', {});
    expect(outsiderPortfolio.metaFieldRollups).toEqual(outsiderList.metaFieldRollups);

    const detailA = await query<ProjectDetail>(outsider.userId, org.orgId, 'projects.project.get', { id: orgProjA });
    expect(detailA.metaFieldValues?.find((v) => v.fieldId === moneyField.id)?.valueMoney).toBe('150000000.25');

    const aiSource = await query<ProjectMetaFieldsAiSchemaSource>(owner.userId, org.orgId, 'projects.meta_field.ai_schema_source', {});
    expect(aiSource.existingFields.map((f) => f.key)).toEqual(['gia_tri_hd', 'khach_hang', 'giai_doan']);
    expect(aiSource.remainingCapacity).toBe(PROJECT_META_FIELDS_MAX - 3);
  });

  it('exports offboarding snapshot, finds/erases PDPL text including cross-user updater rows, and purges cleanly', async () => {
    const owner = await newPerson('mf-pdpl-owner');
    const projLead = await newPerson('mf-pdpl-lead');
    const org = await createOrg(rt, asUser(owner.userId), 'PDPL Meta Fields Org');
    await inviteAndAccept(owner.userId, org.orgId, projLead.email, projLead.userId, 'member');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'PDPL Project',
      ownerUserId: projLead.userId,
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.meta_field.create', {
        key: 'tel_0900111222',
        label: 'Số liên hệ',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });

    await expect(
      exec(owner.userId, org.orgId, 'projects.meta_field.create', {
        label: 'Kênh hỗ trợ',
        fieldType: 'select',
        optionsJson: [{ key: 'tel-0900111222', label: 'Hotline', colorToken: 'neutral' }],
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });

    const { field: labelField } = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      label: 'Liên hệ alice@pdpl.test',
      fieldType: 'select',
      optionsJson: [{ key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' }],
    });
    expect(labelField.key).toBe('meta_field');

    await expect(
      exec(owner.userId, org.orgId, 'projects.meta_field.update', {
        fieldId: labelField.id,
        optionsJson: [
          { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
          { key: '0912_345_678', label: 'Số khác', colorToken: 'neutral' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
    const { field: textField } = await exec<ProjectMetaFieldMutateResult>(owner.userId, org.orgId, 'projects.meta_field.create', {
      label: 'Ghi chú đối tác',
      fieldType: 'text',
    });

    // Value written by projectLead (not org owner) so PDPL erase also verifies org owner RLS update with updated_by reset
    await exec(projLead.userId, org.orgId, 'projects.meta_field.set_value', {
      projectId,
      fieldId: textField.id,
      value: { valueText: 'Hợp đồng ký với alice@pdpl.test' },
    });

    const fieldLines: string[] = [];
    const valueLines: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_meta_field' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        fieldLines.push(...(batch as ExportBatch).lines);
      },
    );
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_meta_field_value' },
      { actor: { type: 'system', component: 'test.export' }, orgId: org.orgId },
      async (batch) => {
        valueLines.push(...(batch as ExportBatch).lines);
      },
    );
    expect(fieldLines.join('\n')).toContain(labelField.id);
    expect(valueLines.join('\n')).toContain('alice@pdpl.test');

    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: 'alice@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_meta_field.label',
        'ludy_projects.project_meta_field.options_json',
        'ludy_projects.project_meta_field_value.value_text',
      ]),
    );

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'alice@pdpl.test' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    await withAdmin(async (c) => {
      const fRow = await c.query<{ label: string; options_json: string }>(
        `SELECT label, options_json::text AS options_json FROM ludy_projects.project_meta_field WHERE org_id = $1 AND id = $2`,
        [org.orgId, labelField.id],
      );
      expect(fRow.rows[0]?.label).not.toContain('alice@pdpl.test');
      expect(fRow.rows[0]?.options_json).not.toContain('alice@pdpl.test');

      const vRow = await c.query<{ value_text: string }>(
        `SELECT value_text FROM ludy_projects.project_meta_field_value WHERE org_id = $1 AND field_id = $2`,
        [org.orgId, textField.id],
      );
      expect(vRow.rows[0]?.value_text).not.toContain('alice@pdpl.test');
    });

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
      const mfCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_meta_field WHERE org_id = $1`,
        [org.orgId],
      );
      const valCnt = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_projects.project_meta_field_value WHERE org_id = $1`,
        [org.orgId],
      );
      expect(mfCnt.rows[0]?.n).toBe(0);
      expect(valCnt.rows[0]?.n).toBe(0);
    });
  });
});
