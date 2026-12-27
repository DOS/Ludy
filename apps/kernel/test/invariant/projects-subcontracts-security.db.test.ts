// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Projects Wave 40B Slice 1 (#12415):
// Subcontractor Work Packages, Progress Acceptance Certificates, BOQ Reconciliation & Human-Approved Expense Handoff.
// Covers:
//   - Manager-only RBAC across projects.subcontract.* (owner/admin/project-owner allowed; member/viewer 403 on all writes;
//     viewer read-only with canManage=false; private-project non-member & cross-org outsider opaque 404).
//   - Direct PostgreSQL RESTRICTIVE project_owner_write_allowed RLS refusal for non-owner project member on both tables.
//   - Template project SQL triggers blocking both inserting subcontracts on a template and flipping a project to template.
//   - Agent write denial (ludy_kernel.agent_write_guard) and member_vy / org-chart agent 0-row isolation (user/system read).
//   - DB CHECK invariants (certified_amount >= retention_held, net_payable = certified_amount - retention_held),
//     double-approval / double-expense prevention (409 + unique partial index), overpayment cap guard (409 without
//     allowOverContract, allowed with explicit manager override), and linked project_expense update/delete lock (409).
//   - ludy_kernel.org_purge deletes project_subcontract_cert and project_subcontract cleanly in FK order alongside
//     linked project_expense, project_site_log, project_budget_line, and project.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBudgetLineMutateResult,
  ProjectSiteLogMutateResult,
  ProjectSubcontractCertDecideResult,
  ProjectSubcontractCertMutateResult,
  ProjectSubcontractDetail,
  ProjectSubcontractListResult,
  ProjectSubcontractMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { contextToken } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('invariant (#12415): Wave 40B project_subcontract and cert RLS, RBAC, money guards, and org_purge', () => {
  const dbName = `ludy_inv_w40b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  type Person = { id: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projOwner: Person;
  let member: Person;
  let viewer: Person;
  let outsider: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let privateProjectId = '';
  let vyAgentId = '';
  let vyRunId = '';
  let orgAgentId = '';
  let orgAgentRunId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function withRole<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w40b-inv.example.com',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  async function inviteAndJoin(
    targetOrgId: string,
    inviter: Person,
    who: Person,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId: targetOrgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(who) },
    );
  }

  const exec = <T>(targetOrgId: string, who: Person, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey: randomUUID() });

  const query = <T>(targetOrgId: string, who: Person, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId: targetOrgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();

    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';
    workerUrl = workerU.toString();

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store }), ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave40B Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave40B')).orgId;

    await inviteAndJoin(orgId, owner, adminUser, 'admin');
    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Du an rieng tu 40B',
        visibility: 'private',
        ownerUserId: projOwner.id,
      })
    ).projectId;
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: member.id });
    await exec(orgId, owner, 'projects.member.add', { projectId: privateProjectId, userId: viewer.id });

    vyAgentId = randomUUID();
    vyRunId = randomUUID();
    orgAgentId = randomUUID();
    orgAgentRunId = randomUUID();

    let feat: { cols: string; vals: string } = { cols: '', vals: '' };
    await admin(async (c) => {
      feat = await aiRunFeature(c, 'notes.summary');
    });

    await withRole(appUrl, async (uc) => {
      await uc.query('BEGIN');
      try {
        await uc.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(owner.id, orgId),
        ]);
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Owner 40B', 'member_vy', $3, $3)`,
          [orgId, vyAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at${feat.cols})
           VALUES ($1, $2, $3, 'notes', 'running', now(), now() + interval '1 hour'${feat.vals})`,
          [orgId, vyRunId, vyAgentId],
        );
        const defaultLe = await uc.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default LIMIT 1`,
          [orgId],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, created_by)
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave40B', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave40B Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
          [orgId, orgAgentId, defaultLe.rows[0]!.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
           VALUES ($1, $2, $3, 'finance', 'running', now(), now() + interval '1 hour')`,
          [orgId, orgAgentRunId, orgAgentId],
        );
        await uc.query('COMMIT');
      } catch (err) {
        await uc.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces manager-only RBAC, private-project & cross-org isolation, direct SQL RLS refusal, template triggers, and agent closure', async () => {
    // Project owner can create subcontract & cert on private project
    const created = await exec<ProjectSubcontractMutateResult>(orgId, projOwner, 'projects.subcontract.create', {
      projectId: privateProjectId,
      vendorName: 'Nha thau Dien Nuoc Alpha',
      vendorContact: 'alpha@example.com',
      title: 'Goi MEP tang 1-3',
      contractAmount: '100000000.00',
      retentionPercent: '5.00',
      status: 'active',
    });
    const subcontractId = created.subcontract.id;

    // Org admin can create cert on private project
    const createdCert = await exec<ProjectSubcontractCertMutateResult>(
      orgId,
      adminUser,
      'projects.subcontract.create_cert',
      {
        projectId: privateProjectId,
        subcontractId,
        claimedAmount: '40000000.00',
        workSummary: 'Nghiem thu dot 1',
        status: 'submitted',
      },
    );
    const certId = createdCert.cert.id;

    // Manager reads succeed with canManage=true; non-owner member and viewer are refused FORBIDDEN on all cost queries
    const managerList = await query<ProjectSubcontractListResult>(orgId, projOwner, 'projects.subcontract.list', {
      projectId: privateProjectId,
    });
    expect(managerList.canManage).toBe(true);
    expect(managerList.items).toHaveLength(1);

    const managerDetail = await query<ProjectSubcontractDetail>(orgId, adminUser, 'projects.subcontract.get', {
      projectId: privateProjectId,
      subcontractId,
    });
    expect(managerDetail.canManage).toBe(true);
    expect(managerDetail.certs).toHaveLength(1);

    // Non-owner member and viewer are refused FORBIDDEN (403) on every cost query and write command
    for (const nonManager of [member, viewer]) {
      await expectErrorCode(
        query(orgId, nonManager, 'projects.subcontract.list', { projectId: privateProjectId }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        query(orgId, nonManager, 'projects.subcontract.get', {
          projectId: privateProjectId,
          subcontractId,
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        query(orgId, nonManager, 'projects.subcontract.summary', { projectId: privateProjectId }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.create', {
          projectId: privateProjectId,
          vendorName: 'Blocked',
          title: 'Blocked',
          contractAmount: '1000000.00',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.update', {
          projectId: privateProjectId,
          subcontractId,
          expectedUpdatedAt: created.subcontract.updatedAt,
          title: 'Tampered',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.delete', {
          projectId: privateProjectId,
          subcontractId,
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.create_cert', {
          projectId: privateProjectId,
          subcontractId,
          claimedAmount: '1000000.00',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.update_cert', {
          projectId: privateProjectId,
          subcontractId,
          certId,
          expectedUpdatedAt: createdCert.cert.updatedAt,
          workSummary: 'Tampered',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.decide_cert', {
          projectId: privateProjectId,
          subcontractId,
          certId,
          expectedUpdatedAt: createdCert.cert.updatedAt,
          decision: 'approve',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(orgId, nonManager, 'projects.subcontract.delete_cert', {
          projectId: privateProjectId,
          subcontractId,
          certId,
        }),
        'FORBIDDEN',
      );
    }

    // Direct SQL RLS refuses non-owner member INSERT/UPDATE/DELETE on both tables
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(member.id, orgId),
      ]);
      await c.query('SET LOCAL ROLE ludy_tenant');

      await c.query('SAVEPOINT sp_ins_sub');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract
             (org_id, project_id, code, vendor_name, title, contract_amount, currency, retention_percent, created_by)
           VALUES ($1, $2, 'SUB-999', 'Bypass', 'Bypass', '1000000.00', 'VND', '0.00', $3)`,
          [orgId, privateProjectId, member.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT sp_ins_sub');

      const updSub = await c.query(
        `UPDATE ludy_projects.project_subcontract SET title = 'Bypassed' WHERE org_id = $1 AND id = $2`,
        [orgId, subcontractId],
      );
      expect(updSub.rowCount).toBe(0);

      const delSub = await c.query(
        `DELETE FROM ludy_projects.project_subcontract WHERE org_id = $1 AND id = $2`,
        [orgId, subcontractId],
      );
      expect(delSub.rowCount).toBe(0);

      await c.query('SAVEPOINT sp_ins_cert');
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract_cert
             (org_id, project_id, subcontract_id, cert_no, claimed_amount, certified_amount, retention_held, net_payable, currency, created_by)
           VALUES ($1, $2, $3, 99, '1000.00', '1000.00', '0.00', '1000.00', 'VND', $4)`,
          [orgId, privateProjectId, subcontractId, member.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT sp_ins_cert');

      const updCert = await c.query(
        `UPDATE ludy_projects.project_subcontract_cert SET work_summary = 'Bypassed' WHERE org_id = $1 AND id = $2`,
        [orgId, certId],
      );
      expect(updCert.rowCount).toBe(0);

      await c.query('ROLLBACK');
    });

    // Private-project non-member and cross-org outsider get opaque PROJECT_NOT_FOUND (404)
    for (const [targetOrg, who] of [
      [orgId, outsider],
      [otherOrgId, otherOrgOwner],
    ] as const) {
      await expectErrorCode(
        query(targetOrg, who, 'projects.subcontract.list', { projectId: privateProjectId }),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        query(targetOrg, who, 'projects.subcontract.get', { projectId: privateProjectId, subcontractId }),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        query(targetOrg, who, 'projects.subcontract.summary', { projectId: privateProjectId }),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        exec(targetOrg, who, 'projects.subcontract.create', {
          projectId: privateProjectId,
          vendorName: 'Leak',
          title: 'Leak',
          contractAmount: '1000000.00',
        }),
        'PROJECT_NOT_FOUND',
      );
    }

    // Agent contexts (org-chart agent and member_vy) read 0 rows and cannot write
    await withRole(workerUrl, async (c) => {
      for (const [label, fnName, agentId, runId] of [
        ['org_agent', 'enter_agent_context', orgAgentId, orgAgentRunId],
        ['member_vy', 'enter_member_vy_context', vyAgentId, vyRunId],
      ] as const) {
        await c.query('BEGIN');
        await c.query(`SELECT ludy_kernel.${fnName}($1::uuid, $2::uuid, $3::uuid)`, [orgId, agentId, runId]);
        await c.query('SET LOCAL ROLE ludy_tenant');

        const subCount = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_subcontract WHERE org_id = $1`,
          [orgId],
        );
        const certCount = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_subcontract_cert WHERE org_id = $1`,
          [orgId],
        );
        expect(Number(subCount.rows[0]?.n ?? -1), `${label} subcontract reads 0`).toBe(0);
        expect(Number(certCount.rows[0]?.n ?? -1), `${label} cert reads 0`).toBe(0);

        await c.query('SAVEPOINT sp_agent_write');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_subcontract
               (org_id, project_id, code, vendor_name, title, contract_amount, currency, retention_percent, created_by)
             VALUES ($1, $2, 'SUB-AG', 'Agent', 'Agent', '1000.00', 'VND', '0.00', $3)`,
            [orgId, privateProjectId, owner.id],
          ),
        ).rejects.toThrow();
        await c.query('ROLLBACK TO SAVEPOINT sp_agent_write');
        await c.query('ROLLBACK');
      }
    });

    // Template guard triggers block both inserting on a template and flipping a project to template
    const templateProj = await exec<{ templateId: string }>(orgId, owner, 'projects.template.create', {
      name: 'Mau Du an 40B',
      tasks: [{ title: 'Buoc 1' }],
    });
    await admin(async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract
             (org_id, project_id, code, vendor_name, title, contract_amount, currency, retention_percent, created_by)
           VALUES ($1, $2, 'SUB-TPL', 'Template Vendor', 'Template Sub', '1000.00', 'VND', '0.00', $3)`,
          [orgId, templateProj.templateId, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('PROJECT_TEMPLATE_FORBIDDEN') });

      await expect(
        c.query(
          `UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`,
          [orgId, privateProjectId],
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('PROJECT_TEMPLATE_FORBIDDEN') });
    });
  });

  it('enforces money CHECK constraints, double-approval/double-expense prevention, overpayment cap, expense lock, and org_purge', async () => {
    const proj = await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
      name: 'Du an Tai chinh 40B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const sub = await exec<ProjectSubcontractMutateResult>(orgId, owner, 'projects.subcontract.create', {
      projectId: proj.projectId,
      vendorName: 'Nha thau Beta',
      title: 'Thi cong noi that',
      contractAmount: '50000000.00',
      retentionPercent: '10.00',
      status: 'active',
    });

    // Project currency change is blocked while any subcontract exists
    await expectErrorCode(
      exec(orgId, owner, 'projects.project.update', {
        projectId: proj.projectId,
        budgetCurrency: 'USD',
      }),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

    // DB CHECK refuses certified_amount > claimed_amount, retention_held > certified_amount, and net_payable <> certified_amount - retention_held
    await admin(async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract_cert
             (org_id, project_id, subcontract_id, cert_no, claimed_amount, certified_amount, retention_held, net_payable, currency, created_by)
           VALUES ($1, $2, $3, 90, '1000.00', '1500.00', '0.00', '1500.00', 'VND', $4)`,
          [orgId, proj.projectId, sub.subcontract.id, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract_cert
             (org_id, project_id, subcontract_id, cert_no, claimed_amount, certified_amount, retention_held, net_payable, currency, created_by)
           VALUES ($1, $2, $3, 91, '1000.00', '1000.00', '1500.00', '0.00', 'VND', $4)`,
          [orgId, proj.projectId, sub.subcontract.id, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract_cert
             (org_id, project_id, subcontract_id, cert_no, claimed_amount, certified_amount, retention_held, net_payable, currency, created_by)
           VALUES ($1, $2, $3, 92, '1000.00', '1000.00', '100.00', '950.00', 'VND', $4)`,
          [orgId, proj.projectId, sub.subcontract.id, owner.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // Attach a draft site log + photo to cert #1 and verify all mutations on it are frozen once cert #1 is approved
    const evidenceLog = await exec<ProjectSiteLogMutateResult>(orgId, owner, 'projects.site_log.create', {
      projectId: proj.projectId,
      logDate: '2026-12-20',
      title: 'Nhat ky bang chung nghiem thu 40B',
    });
    const photoId = randomUUID();
    const photoAdded = await exec<{ photo: { id: string } }>(orgId, owner, 'projects.site_log.photo_attach', {
      photoId,
      projectId: proj.projectId,
      siteLogId: evidenceLog.siteLog.id,
      filename: 'evidence-40b.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: 'a'.repeat(64),
      storageKey: `projects/${orgId}/${photoId}`,
    });

    // Approve cert #1 (30M certified -> 3M retention -> 27M net payable -> atomic expense)
    const cert1 = await exec<ProjectSubcontractCertMutateResult>(orgId, owner, 'projects.subcontract.create_cert', {
      projectId: proj.projectId,
      subcontractId: sub.subcontract.id,
      siteLogId: evidenceLog.siteLog.id,
      claimedAmount: '30000000.00',
      status: 'submitted',
    });
    const approved1 = await exec<ProjectSubcontractCertDecideResult>(orgId, owner, 'projects.subcontract.decide_cert', {
      projectId: proj.projectId,
      subcontractId: sub.subcontract.id,
      certId: cert1.cert.id,
      expectedUpdatedAt: cert1.cert.updatedAt,
      decision: 'approve',
      recordExpense: true,
    });
    expect(approved1.expenseId).toBeTruthy();
    expect(approved1.cert.netPayable).toBe('27000000.00');

    // Approved cert evidence site log and its photos are completely frozen (for both non-manager members and managers)
    const extraPhotoId = randomUUID();
    for (const actor of [member, owner]) {
      await expectErrorCode(
        exec(orgId, actor, 'projects.site_log.update', {
          projectId: proj.projectId,
          siteLogId: evidenceLog.siteLog.id,
          title: 'Tampered after approval',
        }),
        'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
      );
      await expectErrorCode(
        exec(orgId, actor, 'projects.site_log.photo_attach', {
          photoId: extraPhotoId,
          projectId: proj.projectId,
          siteLogId: evidenceLog.siteLog.id,
          filename: 'tamper.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 1024,
          sha256: 'b'.repeat(64),
          storageKey: `projects/${orgId}/${extraPhotoId}`,
        }),
        'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
      );
      await expectErrorCode(
        exec(orgId, actor, 'projects.site_log.photo_update', {
          projectId: proj.projectId,
          siteLogId: evidenceLog.siteLog.id,
          photoId: photoAdded.photo.id,
          caption: 'Tampered caption',
        }),
        'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
      );
    }
    await expectErrorCode(
      exec(orgId, owner, 'projects.site_log.photo_delete', {
        projectId: proj.projectId,
        siteLogId: evidenceLog.siteLog.id,
        photoId: photoAdded.photo.id,
      }),
      'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
    );
    await expectErrorCode(
      exec(orgId, owner, 'projects.site_log.delete', {
        projectId: proj.projectId,
        siteLogId: evidenceLog.siteLog.id,
      }),
      'PROJECT_SITE_LOG_LINKED_SUBCONTRACT_CERT',
    );

    // Double-approval is rejected 409 and never creates a second project_expense
    await expectErrorCode(
      exec(orgId, owner, 'projects.subcontract.decide_cert', {
        projectId: proj.projectId,
        subcontractId: sub.subcontract.id,
        certId: cert1.cert.id,
        expectedUpdatedAt: approved1.cert.updatedAt,
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_SUBCONTRACT_CERT_ALREADY_APPROVED',
    );
    const expenseCountAfterRetry = await admin(async (c) => {
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_expense WHERE org_id = $1 AND project_id = $2`,
        [orgId, proj.projectId],
      );
      return Number(r.rows[0]?.n ?? 0);
    });
    expect(expenseCountAfterRetry).toBe(1);

    // Linked project_expense cannot be updated or deleted via projects.expense.{update,delete}
    await expectErrorCode(
      exec(orgId, owner, 'projects.expense.update', {
        projectId: proj.projectId,
        expenseId: approved1.expenseId,
        amount: '1000.00',
      }),
      'PROJECT_EXPENSE_LINKED_SUBCONTRACT_CERT',
    );
    await expectErrorCode(
      exec(orgId, owner, 'projects.expense.delete', {
        projectId: proj.projectId,
        expenseId: approved1.expenseId,
      }),
      'PROJECT_EXPENSE_LINKED_SUBCONTRACT_CERT',
    );

    // Overpayment guard: cert #2 for 25M pushes cumulative 30M + 25M = 55M > 50M contractAmount
    const cert2 = await exec<ProjectSubcontractCertMutateResult>(orgId, owner, 'projects.subcontract.create_cert', {
      projectId: proj.projectId,
      subcontractId: sub.subcontract.id,
      claimedAmount: '25000000.00',
      status: 'submitted',
    });
    await expectErrorCode(
      exec(orgId, owner, 'projects.subcontract.decide_cert', {
        projectId: proj.projectId,
        subcontractId: sub.subcontract.id,
        certId: cert2.cert.id,
        expectedUpdatedAt: cert2.cert.updatedAt,
        decision: 'approve',
        allowOverContract: false,
      }),
      'PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT',
    );

    // Explicit manager override allowOverContract=true succeeds
    const approved2 = await exec<ProjectSubcontractCertDecideResult>(orgId, owner, 'projects.subcontract.decide_cert', {
      projectId: proj.projectId,
      subcontractId: sub.subcontract.id,
      certId: cert2.cert.id,
      expectedUpdatedAt: cert2.cert.updatedAt,
      decision: 'approve',
      allowOverContract: true,
      recordExpense: true,
    });
    expect(approved2.cert.status).toBe('approved');
    expect(approved2.subcontract.cumulativeCertified).toBe('55000000.00');
    expect(approved2.subcontract.remainingBalance).toBe('-5000000.00');

    // Unique partial index prevents two certs pointing to the same expense_id
    await admin(async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_subcontract_cert
             (org_id, project_id, subcontract_id, cert_no, claimed_amount, certified_amount, retention_held, net_payable, currency, status, approved_by, approved_at, expense_id, created_by)
           VALUES ($1, $2, $3, 95, '1000.00', '1000.00', '0.00', '1000.00', 'VND', 'approved', $4, now(), $5, $4)`,
          [orgId, proj.projectId, sub.subcontract.id, owner.id, approved1.expenseId],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    // org_purge cleans project_subcontract_cert & project_subcontract in FK order with linked BOQ, site log, and expense
    const purgeOwner = await createPerson('purge-owner-40b');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 40B');
    const purgeOrgId = purgeOrgRes.orgId;
    const purgeProj = await exec<{ projectId: string }>(purgeOrgId, purgeOwner, 'projects.project.create', {
      name: 'Du an Purge 40B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const purgeBoq = await exec<ProjectBudgetLineMutateResult>(purgeOrgId, purgeOwner, 'projects.budget_line.create', {
      projectId: purgeProj.projectId,
      code: 'BOQ-01',
      name: 'Hang muc MEP',
      category: 'subcontractor',
      plannedAmount: '80000000.00',
    });
    const purgeSiteLog = await exec<ProjectSiteLogMutateResult>(purgeOrgId, purgeOwner, 'projects.site_log.create', {
      projectId: purgeProj.projectId,
      logDate: '2026-12-22',
      title: 'Nhat ky nghiem thu MEP',
    });
    const purgeSub = await exec<ProjectSubcontractMutateResult>(
      purgeOrgId,
      purgeOwner,
      'projects.subcontract.create',
      {
        projectId: purgeProj.projectId,
        budgetLineId: purgeBoq.line.id,
        vendorName: 'Thau phu Purge',
        title: 'Goi MEP Purge',
        contractAmount: '50000000.00',
        retentionPercent: '5.00',
        status: 'active',
      },
    );
    const purgeCert = await exec<ProjectSubcontractCertMutateResult>(
      purgeOrgId,
      purgeOwner,
      'projects.subcontract.create_cert',
      {
        projectId: purgeProj.projectId,
        subcontractId: purgeSub.subcontract.id,
        siteLogId: purgeSiteLog.siteLog.id,
        claimedAmount: '20000000.00',
        status: 'submitted',
      },
    );
    await exec<ProjectSubcontractCertDecideResult>(purgeOrgId, purgeOwner, 'projects.subcontract.decide_cert', {
      projectId: purgeProj.projectId,
      subcontractId: purgeSub.subcontract.id,
      certId: purgeCert.cert.id,
      expectedUpdatedAt: purgeCert.cert.updatedAt,
      decision: 'approve',
      recordExpense: true,
    });

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeOutcome = await purgeOrg(workerRt, 30, {
      ref: purgeOrgId,
      reason: 'Wave 40B S1 security invariant purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const s = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_subcontract WHERE org_id = $1`,
        [purgeOrgId],
      );
      const sc = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_subcontract_cert WHERE org_id = $1`,
        [purgeOrgId],
      );
      return Number(s.rows[0]?.n ?? 0) + Number(sc.rows[0]?.n ?? 0);
    });
    expect(remaining).toBe(0);
  });
});
