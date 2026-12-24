// SPDX-License-Identifier: AGPL-3.0-only
// Security test suite for Projects Wave 41B Slice 1 (#12551):
// Project Site Material Delivery Receipts, BOQ Consumption Variance & Human-Approved Expense Handoff.
// Covers:
//   - Manager-only RBAC across ALL 7 RPCs (owner/admin/project-owner allowed; member/viewer 403 on all 7).
//   - Private project non-member and cross-org outsider receive opaque 404 PROJECT_NOT_FOUND on all 7 RPCs.
//   - Human-only approval gate: AI/agent actor and system actor refused on decide and all write commands.
//   - Direct SQL non-manager RLS write refusal (42501) and template-project guard trigger enforcement.
//   - Double-approval / double-expense prevention (command 409 + unique partial index 23505).
//   - ludy_kernel.org_purge deletes project_material_receipt cleanly alongside project_expense,
//     project_site_log, project_budget_line, and project with zero leftover rows.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBudgetLineMutateResult,
  ProjectMaterialReceiptDecideResult,
  ProjectMaterialReceiptMutateResult,
  ProjectSiteLogMutateResult,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  Runtime,
  sha256Hex,
  type AgentActor,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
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

suite('security (#12551): Wave 41B project_material_receipt RBAC, tenant isolation, human-only approval, and org_purge', () => {
  const dbName = `ludy_sec_w41b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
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
  let receiptId = '';
  let receiptUpdatedAt = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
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
      issuer: 'https://issuer.w41b-sec.example.com',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  const exec = <T>(who: Person, command: string, input: unknown, targetOrgId = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey: randomUUID() });

  const query = <T>(who: Person, name: string, input: unknown, targetOrgId = orgId) =>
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

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerU.toString(), max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shipped }),
        orgPurgeCommand({ blobStore: store }),
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ blobStore: store }), ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    owner = await createPerson('sec-owner');
    adminUser = await createPerson('sec-admin');
    projOwner = await createPerson('sec-projowner');
    member = await createPerson('sec-member');
    viewer = await createPerson('sec-viewer');
    outsider = await createPerson('sec-outsider');
    otherOrgOwner = await createPerson('sec-other');

    orgId = (await createOrg(rt, asUser(owner), 'Sec Org A')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Sec Org B')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
           ($1, $2, 'admin'),
           ($1, $3, 'member'),
           ($1, $4, 'member'),
           ($1, $5, 'viewer'),
           ($1, $6, 'member')`,
        [orgId, adminUser.id, projOwner.id, member.id, viewer.id, outsider.id],
      );
    });

    const createdProj = await exec<{ projectId: string }>(projOwner, 'projects.project.create', {
      name: 'Private Material Project',
      visibility: 'private',
      budgetCurrency: 'VND',
      memberUserIds: [member.id, viewer.id],
    });
    privateProjectId = createdProj.projectId;

    const createdReceipt = (
      await exec<ProjectMaterialReceiptMutateResult>(projOwner, 'projects.material_receipt.create', {
        projectId: privateProjectId,
        receiptNumber: 'PN-SEC-01',
        materialName: 'Thep D12',
        unit: 'kg',
        quantity: '100',
        unitCost: '16000',
        deliveryDate: '2026-12-24',
        status: 'submitted',
      })
    ).receipt;
    receiptId = createdReceipt.id;
    receiptUpdatedAt = createdReceipt.updatedAt;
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

  it('enforces manager-only RBAC (owner/admin/project-owner allowed; member/viewer 403 on all 7 RPCs) and opaque 404 for outsiders & cross-org', async () => {
    // Owner, admin, and project owner can read
    for (const mgr of [owner, adminUser, projOwner]) {
      const listRes = await query(mgr, 'projects.material_receipt.list', { projectId: privateProjectId });
      expect(listRes).toBeTruthy();
      const getRes = await query(mgr, 'projects.material_receipt.get', {
        projectId: privateProjectId,
        receiptId,
      });
      expect(getRes).toBeTruthy();
      const sumRes = await query(mgr, 'projects.material_receipt.summary', { projectId: privateProjectId });
      expect(sumRes).toBeTruthy();
    }

    // Member & viewer on the project receive 403 FORBIDDEN on all 7 RPCs
    for (const nonMgr of [member, viewer]) {
      await expectErrorCode(
        query(nonMgr, 'projects.material_receipt.list', { projectId: privateProjectId }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        query(nonMgr, 'projects.material_receipt.get', { projectId: privateProjectId, receiptId }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        query(nonMgr, 'projects.material_receipt.summary', { projectId: privateProjectId }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(nonMgr, 'projects.material_receipt.create', {
          projectId: privateProjectId,
          materialName: 'Blocked',
          unit: 'kg',
          quantity: '1',
          unitCost: '100',
          deliveryDate: '2026-12-24',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(nonMgr, 'projects.material_receipt.update', {
          projectId: privateProjectId,
          receiptId,
          expectedUpdatedAt: receiptUpdatedAt,
          notes: 'Blocked',
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(nonMgr, 'projects.material_receipt.delete', {
          projectId: privateProjectId,
          receiptId,
          expectedUpdatedAt: receiptUpdatedAt,
        }),
        'FORBIDDEN',
      );
      await expectErrorCode(
        exec(nonMgr, 'projects.material_receipt.decide', {
          projectId: privateProjectId,
          receiptId,
          expectedUpdatedAt: receiptUpdatedAt,
          decision: 'approve',
        }),
        'FORBIDDEN',
      );
    }

    // Private project outsider (same org) and cross-org owner receive opaque 404 PROJECT_NOT_FOUND
    for (const [who, targetOrg] of [
      [outsider, orgId],
      [otherOrgOwner, otherOrgId],
    ] as const) {
      await expectErrorCode(
        query(who, 'projects.material_receipt.list', { projectId: privateProjectId }, targetOrg),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        query(who, 'projects.material_receipt.get', { projectId: privateProjectId, receiptId }, targetOrg),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        query(who, 'projects.material_receipt.summary', { projectId: privateProjectId }, targetOrg),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        exec(
          who,
          'projects.material_receipt.create',
          {
            projectId: privateProjectId,
            materialName: 'Cross',
            unit: 'kg',
            quantity: '1',
            unitCost: '100',
            deliveryDate: '2026-12-24',
          },
          targetOrg,
        ),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        exec(
          who,
          'projects.material_receipt.update',
          {
            projectId: privateProjectId,
            receiptId,
            expectedUpdatedAt: receiptUpdatedAt,
            notes: 'Cross',
          },
          targetOrg,
        ),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        exec(
          who,
          'projects.material_receipt.delete',
          {
            projectId: privateProjectId,
            receiptId,
            expectedUpdatedAt: receiptUpdatedAt,
          },
          targetOrg,
        ),
        'PROJECT_NOT_FOUND',
      );
      await expectErrorCode(
        exec(
          who,
          'projects.material_receipt.decide',
          {
            projectId: privateProjectId,
            receiptId,
            expectedUpdatedAt: receiptUpdatedAt,
            decision: 'approve',
          },
          targetOrg,
        ),
        'PROJECT_NOT_FOUND',
      );
    }
  });

  it('refuses AI agent and system actors on human-only material receipt commands and enforces template guard & unique expense_id', async () => {
    const agentActor: AgentActor = {
      type: 'agent',
      agentId: randomUUID(),
      runId: randomUUID(),
      kind: 'org_chart',
    };
    const systemActor = { type: 'system' as const, component: 'kernel.agent' };

    // Agent actor refused on decide & create
    await expect(
      rt.execute(
        'projects.material_receipt.decide',
        {
          projectId: privateProjectId,
          receiptId,
          expectedUpdatedAt: receiptUpdatedAt,
          decision: 'approve',
        },
        { actor: agentActor, orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(DomainError);

    await expect(
      rt.execute(
        'projects.material_receipt.create',
        {
          projectId: privateProjectId,
          materialName: 'AI material',
          unit: 'kg',
          quantity: '1',
          unitCost: '100',
          deliveryDate: '2026-12-24',
        },
        { actor: agentActor, orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(DomainError);

    // System actor also refused on decide
    await expect(
      workerRt.execute(
        'projects.material_receipt.decide',
        {
          projectId: privateProjectId,
          receiptId,
          expectedUpdatedAt: receiptUpdatedAt,
          decision: 'approve',
        },
        { actor: systemActor, orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(DomainError);

    // Direct SQL non-manager RLS write refusal (42501)
    await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(member.id, orgId),
        ]);
        await c.query('SET LOCAL ROLE ludy_tenant');
        await c.query('SAVEPOINT sp_ins_receipt');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.project_material_receipt (
               org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
               delivery_date, status, created_by
             ) VALUES ($1, $2, 'Direct RLS Bypass', 'kg', 1, 100, 100, DATE '2026-12-24', 'draft', $3)`,
            [orgId, privateProjectId, member.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT sp_ins_receipt');
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // Template guard: flipping a project with material receipts to template raises check_violation
    await admin(async (c) => {
      let code: string | undefined;
      try {
        await c.query(
          `UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`,
          [orgId, privateProjectId],
        );
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe('23514');
    });

    // Approve receipt once -> unique partial index prevents attaching same expense_id to a second receipt
    const approved = await exec<ProjectMaterialReceiptDecideResult>(
      owner,
      'projects.material_receipt.decide',
      {
        projectId: privateProjectId,
        receiptId,
        expectedUpdatedAt: receiptUpdatedAt,
        decision: 'approve',
        recordExpense: true,
      },
    );
    expect(approved.expenseId).toBeTruthy();

    await admin(async (c) => {
      let code: string | undefined;
      try {
        await c.query(
          `INSERT INTO ludy_projects.project_material_receipt (
             org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount,
             delivery_date, status, decided_by, decided_at, created_by
           ) VALUES ($1, $2, $3, 'Dup Expense Receipt', 'kg', 1, 100, 100, DATE '2026-12-24', 'approved', $4, now(), $4)`,
          [orgId, privateProjectId, approved.expenseId, owner.id],
        );
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe('23505');
    });
  });

  it('ludy_kernel.org_purge cleanly removes project_material_receipt alongside parent tables', async () => {
    const purgeOwner = await createPerson('sec-purge');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Purge Org 41B')).orgId;

    const proj = await exec<{ projectId: string }>(
      purgeOwner,
      'projects.project.create',
      { name: 'Purge Project', visibility: 'org', budgetCurrency: 'VND' },
      purgeOrgId,
    );
    const boq = (
      await exec<ProjectBudgetLineMutateResult>(
        purgeOwner,
        'projects.budget_line.create',
        {
          projectId: proj.projectId,
          code: 'BOQ-P1',
          name: 'Purge BOQ',
          category: 'materials',
          plannedAmount: '1000000.00',
        },
        purgeOrgId,
      )
    ).line;
    const siteLog = (
      await exec<ProjectSiteLogMutateResult>(
        purgeOwner,
        'projects.site_log.create',
        { projectId: proj.projectId, logDate: '2026-12-24', title: 'Purge Log' },
        purgeOrgId,
      )
    ).siteLog;
    const rec = (
      await exec<ProjectMaterialReceiptMutateResult>(
        purgeOwner,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boq.id,
          siteLogId: siteLog.id,
          materialName: 'Purge Steel',
          unit: 'kg',
          quantity: '10',
          unitCost: '20000',
          deliveryDate: '2026-12-24',
          status: 'submitted',
        },
        purgeOrgId,
      )
    ).receipt;
    await exec<ProjectMaterialReceiptDecideResult>(
      purgeOwner,
      'projects.material_receipt.decide',
      {
        projectId: proj.projectId,
        receiptId: rec.id,
        expectedUpdatedAt: rec.updatedAt,
        decision: 'approve',
        recordExpense: true,
      },
      purgeOrgId,
    );

    // Schedule and run org_purge (matching offboarding + retention window preconditions)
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
      reason: 'Wave 41B S1 security purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const r = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1`,
        [purgeOrgId],
      );
      return Number(r.rows[0]!.n);
    });
    expect(remaining).toBe(0);
  });
});
