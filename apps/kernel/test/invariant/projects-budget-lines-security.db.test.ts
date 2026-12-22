// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 37A Slice 1 Project BOQ Budget Lines (#11763):
//   - Manager-only RBAC across projects.budget_line.* (owner/admin/project-owner allowed; outsider 404; member/viewer 403)
//   - Private-project RESTRICTIVE RLS isolation and cross-org tenant isolation on ludy_projects.project_budget_line
//   - Template project rejection via SQL triggers (both inserting budget line on template & flipping project to template)
//   - Agent write denial (ludy_kernel.agent_write_guard) and member_vy / member_briefing 0-row isolation
//   - Offboarding export snapshot includes projects.project_budget_line cleanly
//   - PDPL erasure redacts free-text PII columns (name, note) without violating NOT NULL CHECK constraints
//   - ludy_kernel.org_purge deletes project_budget_line alongside linked expenses, materials, work orders,
//     cash advances, change orders, milestones, and project cleanly with zero FK errors.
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
  ProjectCashAdvanceMutateResult,
  ProjectWorkOrderCreateResult,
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

suite('invariant (#11763): Wave 37A project_budget_line RLS, RBAC, triggers, agent guard, PDPL, offboarding, and org_purge', () => {
  const dbName = `ludy_inv_w37a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let ownerMailId = '';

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37a-inv.test`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w37a-inv.test',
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
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');
    outsider = await createPerson('outsider');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave37A Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave37A')).orgId;

    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an rieng tu 37A', visibility: 'private', ownerUserId: projOwner.id },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    await rt.execute(
      'projects.member.add',
      { projectId: privateProjectId, userId: member.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.add',
      { projectId: privateProjectId, userId: viewer.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    vyAgentId = randomUUID();
    vyRunId = randomUUID();
    orgAgentId = randomUUID();
    orgAgentRunId = randomUUID();
    ownerMailId = randomUUID();

    let feat: { cols: string; vals: string } = { cols: '', vals: '' };
    await admin(async (c) => {
      feat = await aiRunFeature(c, 'notes.summary');
      const noticeCols = await c.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'ludy_meetings' AND table_name = 'morning_notice'`,
      );
      const colNames = new Set(noticeCols.rows.map((r) => r.column_name));
      const cols = ['org_id', 'user_id', 'send_minute', 'time_zone', 'language'];
      const vals = ['$1', '$2', '420', "'Asia/Ho_Chi_Minh'", "'vi'"];
      const updates = ['send_minute = EXCLUDED.send_minute', 'time_zone = EXCLUDED.time_zone'];
      const params: unknown[] = [orgId, owner.id];
      if (colNames.has('enabled')) {
        cols.push('enabled');
        params.push(true);
        vals.push(`$${params.length}`);
        updates.push('enabled = EXCLUDED.enabled');
      }
      if (colNames.has('content')) {
        cols.push('content');
        params.push('full');
        vals.push(`$${params.length}`);
        updates.push('content = EXCLUDED.content');
      }
      await c.query(
        `INSERT INTO ludy_meetings.morning_notice (${cols.join(', ')})
         VALUES (${vals.join(', ')})
         ON CONFLICT (org_id, user_id) DO UPDATE SET ${updates.join(', ')}`,
        params,
      );
      const payload = JSON.stringify({
        lang: 'vi',
        org: 'Cong ty Wave37A Inv',
        path: '/o/wave37a/meetings',
        day: '2026-10-15',
      });
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at)
         VALUES
           ($1, $2, 'transactional', 'meetings.morning', $3, 'meetings.morning', $4, ludy_kernel.mail_address_hash($4),
            'Daily morning briefing', $5::jsonb, $6, 'queued', NULL, now())`,
        [orgId, ownerMailId, owner.id, owner.email, payload, `<${ownerMailId}@ludy.test>`],
      );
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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Wave37A Guard', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave37A', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave37A Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces RBAC, private-project RLS, cross-org isolation, triggers, agent/briefing guards, offboarding export, PDPL erasure, and org_purge on project_budget_line', async () => {
    const pdplEmail = 'pii-wave37a@example.test';
    const today = '2026-10-15';

    // 1. Project owner creates a BOQ line inside the private project.
    const created = await rt.execute<ProjectBudgetLineMutateResult>(
      'projects.budget_line.create',
      {
        projectId: privateProjectId,
        code: 'BOQ-SEC-01',
        name: `Vat tu dien cua ${pdplEmail}`,
        category: 'materials',
        unit: 'bo',
        plannedQuantity: '10',
        plannedUnitRate: '500000',
        note: `Lien he ${pdplEmail} de xac nhan`,
      },
      { actor: asUser(projOwner), orgId, idempotencyKey: randomUUID() },
    );
    expect(created.line.plannedAmount).toBe('5000000.0000');

    // 2. Private-project outsider gets PROJECT_NOT_FOUND; invited member & viewer get FORBIDDEN (manager-only RBAC).
    for (const [who, expectedCode] of [
      [outsider, 'PROJECT_NOT_FOUND'],
      [member, 'FORBIDDEN'],
      [viewer, 'FORBIDDEN'],
    ] as const) {
      await expectErrorCode(
        rt.query('projects.budget_line.list', { projectId: privateProjectId }, { actor: asUser(who), orgId }),
        expectedCode,
      );
      await expectErrorCode(
        rt.query(
          'projects.budget_line.variance_summary',
          { projectId: privateProjectId },
          { actor: asUser(who), orgId },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.create',
          {
            projectId: privateProjectId,
            code: 'BOQ-DENIED',
            name: 'Unauthorized',
            category: 'other',
            plannedAmount: '1000',
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.update',
          {
            projectId: privateProjectId,
            budgetLineId: created.line.id,
            name: 'Unauthorized edit',
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.delete',
          {
            projectId: privateProjectId,
            budgetLineId: created.line.id,
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.bulk_upsert',
          {
            projectId: privateProjectId,
            items: [{ code: 'BOQ-DENIED-2', name: 'Denied', category: 'other', plannedAmount: '1000' }],
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.reorder',
          {
            projectId: privateProjectId,
            orderedIds: [created.line.id],
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
      await expectErrorCode(
        rt.execute(
          'projects.budget_line.batch_assign',
          {
            projectId: privateProjectId,
            budgetLineId: created.line.id,
            assignments: [{ kind: 'expense', id: randomUUID() }],
          },
          { actor: asUser(who), orgId, idempotencyKey: randomUUID() },
        ),
        expectedCode,
      );
    }

    // 3. Direct SQL RLS checks over real login roles.
    const outsiderCount = await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          contextToken(outsider.id, orgId),
        ]);
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_budget_line`,
        );
        return Number(res.rows[0]?.n ?? 0);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(outsiderCount).toBe(0);

    const otherOrgCount = await withRole(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          otherOrgId,
          contextToken(otherOrgOwner.id, otherOrgId),
        ]);
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_budget_line`,
        );
        return Number(res.rows[0]?.n ?? 0);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(otherOrgCount).toBe(0);

    const vyCount = await withRole(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          vyAgentId,
          vyRunId,
        ]);
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_budget_line`,
        );
        return Number(res.rows[0]?.n ?? 0);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(vyCount).toBe(0);

    const briefingCount = await withRole(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          owner.id,
          ownerMailId,
        ]);
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_budget_line`,
        );
        return Number(res.rows[0]?.n ?? 0);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(briefingCount).toBe(0);

    // 4. Agent write guard refuses INSERT from org agent actor on project_budget_line.
    await expect(
      withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            orgAgentId,
            orgAgentRunId,
          ]);
          await c.query(
            `INSERT INTO ludy_projects.project_budget_line (
               org_id, project_id, code, name, category, planned_amount, revised_amount, currency
             ) VALUES ($1, $2, 'BOQ-BOT', 'Agent write', 'other', 1000, 1000, 'VND')`,
            [orgId, privateProjectId],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/agent|policy|permission|rls|guard/i);

    // 5. Template project triggers reject inserting budget lines on templates and flipping a project with budget lines to template.
    const templateId = (
      await rt.execute<{ templateId: string }>(
        'projects.template.create',
        { name: 'Mau du an 37A', tasks: [{ title: 'Khoi dong' }] },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).templateId;

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_budget_line (
             org_id, project_id, code, name, category, planned_amount, revised_amount, currency
           ) VALUES ($1, $2, 'BOQ-TPL', 'Template line', 'other', 1000, 1000, 'VND')`,
          [orgId, templateId],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`,
          [orgId, privateProjectId],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    // 6. Offboarding export snapshot includes projects.project_budget_line cleanly.
    const exportedRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_budget_line' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedRows.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedRows.some((r) => r.id === created.line.id)).toBe(true);

    // 7. PDPL erasure redacts name & note without violating NOT NULL CHECK constraints.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await admin(async (c) => {
      const res = await c.query<{ name: string; note: string | null }>(
        `SELECT name, note FROM ludy_projects.project_budget_line WHERE org_id = $1 AND id = $2`,
        [orgId, created.line.id],
      );
      return res.rows[0]!;
    });
    expect(afterErase.name).not.toContain(pdplEmail);
    expect(afterErase.note ?? '').not.toContain(pdplEmail);

    // 8. ludy_kernel.org_purge deletes project_budget_line + linked cost entities cleanly with zero FK errors.
    const purgeOwner = await createPerson('purge-owner-37a');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 37A');
    const purgeProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 37A', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const pLine = await rt.execute<ProjectBudgetLineMutateResult>(
      'projects.budget_line.create',
      {
        projectId: purgeProjectId,
        code: 'BOQ-PURGE',
        name: 'Line to purge',
        category: 'materials',
        plannedAmount: '10000000',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.expense.create',
      {
        projectId: purgeProjectId,
        budgetLineId: pLine.line.id,
        category: 'other',
        title: 'Expense linked to BOQ',
        incurredOn: today,
        amount: '500000',
        billable: false,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.material.issue',
      {
        projectId: purgeProjectId,
        budgetLineId: pLine.line.id,
        sourceKind: 'manual',
        itemName: 'Steel bar',
        unit: 'kg',
        issuedOn: today,
        quantity: '10',
        unitCost: '20000',
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: purgeProjectId,
        budgetLineId: pLine.line.id,
        vendorName: 'Subcontractor A',
        title: 'Install steel',
        agreedAmount: '1000000',
        asDraft: true,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId },
    );
    await rt.execute<ProjectCashAdvanceMutateResult>(
      'projects.cash_advance.create',
      {
        projectId: purgeProjectId,
        budgetLineId: pLine.line.id,
        recipientName: 'Site lead',
        purpose: 'Buy bolts',
        amount: '500000',
        advanceDate: today,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [
        purgeOrgRes.orgId,
      ]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgRes.orgId,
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
      ref: purgeOrgRes.orgId,
      reason: 'Wave 37A purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');

    const remaining = await admin(async (c) => {
      const res = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_projects.project_budget_line WHERE org_id = $1`,
        [purgeOrgRes.orgId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
    expect(remaining).toBe(0);
  }, 60_000);
});
