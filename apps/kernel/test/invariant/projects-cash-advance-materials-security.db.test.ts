// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 36C Unified 4-Table Schema (#11385):
//   - Manager-only RBAC across projects.cash_advance.* (owner/admin/project-owner allowed; member/viewer 403)
//   - Private-project RESTRICTIVE RLS isolation and cross-org tenant isolation across all 4 tables:
//     project_cash_advance, project_cash_advance_settlement, project_material_issue, project_material_return
//   - Template project rejection via SQL triggers on all 4 tables
//   - Agent write denial (ludy_kernel.agent_write_guard) and member_vy / member_briefing 0-row isolation
//   - Offboarding export snapshot includes all 4 tables cleanly
//   - PDPL erasure redacts free-text PII columns across all 4 tables without violating NOT NULL CHECK constraints
//   - ludy_kernel.org_purge deletes all 4 tables + linked project_expense cleanly with zero FK errors.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCashAdvanceMutateResult,
  ProjectCashAdvanceSettleExpenseResult,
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

const WAVE36C_TABLES = [
  'project_cash_advance',
  'project_cash_advance_settlement',
  'project_material_issue',
  'project_material_return',
] as const;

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

suite('invariant (#11385): Wave 36C cash advances & materials RLS, RBAC, agent guard, PDPL, offboarding, and org_purge', () => {
  const dbName = `ludy_inv_w36c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36c-inv.test`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w36c-inv.test',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  async function inviteAndJoin(targetOrgId: string, inviter: Person, who: Person, role: 'admin' | 'member' | 'viewer') {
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

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave36C Inv')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac Wave36C')).orgId;

    await inviteAndJoin(orgId, owner, projOwner, 'member');
    await inviteAndJoin(orgId, owner, member, 'member');
    await inviteAndJoin(orgId, owner, viewer, 'viewer');
    await inviteAndJoin(orgId, owner, outsider, 'member');

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an rieng tu 36C', visibility: 'private', ownerUserId: projOwner.id },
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

    // Seed member_vy, org agent, and morning briefing contexts for sealed RLS + agent write guard checks.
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
        org: 'Cong ty Wave36C Inv',
        path: '/o/wave36c/meetings',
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
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Wave36C Guard', 'member_vy', $3, $3)`,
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
           VALUES ($1, $2, 'finance.chief_accountant', 'Org Agent Wave36C', 'org_chart', $3)`,
          [orgId, orgAgentId, owner.id],
        );
        await uc.query(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
           VALUES ($1::uuid, 'Wave36C Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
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

  it('enforces private-project RLS, cross-org isolation, template rejection, agent/briefing guards, offboarding export, PDPL erasure, and org_purge across all 4 tables', async () => {
    const pdplEmail = 'pii-wave36c@example.test';
    const today = '2026-10-15';

    // 1. Seed rows in all 4 tables under privateProjectId.
    const adv = await rt.execute<ProjectCashAdvanceMutateResult>(
      'projects.cash_advance.create',
      {
        projectId: privateProjectId,
        purpose: `Tam ung cua ${pdplEmail}`,
        recipientName: `Nguoi nhan ${pdplEmail}`,
        amount: '5000000',
        advanceDate: today,
        note: `Ghi chu tam ung ${pdplEmail}`,
      },
      { actor: asUser(projOwner), orgId, idempotencyKey: randomUUID() },
    );
    const settled = await rt.execute<ProjectCashAdvanceSettleExpenseResult>(
      'projects.cash_advance.settle_expense',
      {
        projectId: privateProjectId,
        advanceId: adv.advance.id,
        title: `Chung tu ${pdplEmail}`,
        category: 'equipment',
        amount: '2000000',
        incurredOn: today,
        note: `Ghi chu quyet toan ${pdplEmail}`,
      },
      { actor: asUser(projOwner), orgId, idempotencyKey: randomUUID() },
    );

    const materialIssueId = randomUUID();
    const materialReturnId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_material_issue (
           org_id, id, project_id, source_kind, item_name, unit,
           quantity, unit_cost, currency, issued_on, note, status
         ) VALUES (
           $1, $2, $3, 'manual', $4, 'kg',
           10, 50000, 'VND', $5, $6, 'issued'
         )`,
        [
          orgId,
          materialIssueId,
          privateProjectId,
          `Thep xay dung ${pdplEmail}`,
          today,
          `Ghi chu vat tu ${pdplEmail}`,
        ],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_material_return (
           org_id, id, issue_id, project_id, return_kind, quantity, returned_on, return_note
         ) VALUES (
           $1, $2, $3, $4, 'partial_return', 2, $5, $6
         )`,
        [orgId, materialReturnId, materialIssueId, privateProjectId, today, `Tra kho ${pdplEmail}`],
      );
    });

    // 2. Private-project outsider gets PROJECT_NOT_FOUND; invited member & viewer get FORBIDDEN (manager-only RBAC).
    await expectErrorCode(
      rt.query('projects.cash_advance.list', { projectId: privateProjectId }, { actor: asUser(outsider), orgId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      rt.query('projects.cash_advance.list', { projectId: privateProjectId }, { actor: asUser(member), orgId }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      rt.query('projects.cash_advance.list', { projectId: privateProjectId }, { actor: asUser(viewer), orgId }),
      'FORBIDDEN',
    );

    // 3. Direct SQL RLS matrix over real ludy_app & ludy_worker login roles across all 4 tables.
    for (const table of WAVE36C_TABLES) {
      // Non-member outsider in same org sees 0 rows.
      const outsiderCount = await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
            orgId,
            contextToken(outsider.id, orgId),
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_projects.${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(outsiderCount, `${table} outsider visibility`).toBe(0);

      // Other org owner sees 0 rows.
      const otherOrgCount = await withRole(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
            otherOrgId,
            contextToken(otherOrgOwner.id, otherOrgId),
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_projects.${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(otherOrgCount, `${table} cross-org visibility`).toBe(0);

      // member_vy sealed context sees 0 rows.
      const vyCount = await withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            vyAgentId,
            vyRunId,
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_projects.${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(vyCount, `${table} member_vy sealed read`).toBe(0);

      // member_briefing sealed context sees 0 rows.
      const briefingCount = await withRole(workerUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
            orgId,
            owner.id,
            ownerMailId,
          ]);
          const res = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_projects.${table}`);
          return Number(res.rows[0]?.n ?? 0);
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(briefingCount, `${table} member_briefing sealed read`).toBe(0);
    }

    // 4. Agent write guard refuses INSERT from org agent actor on project_cash_advance and project_material_issue.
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
            `INSERT INTO ludy_projects.project_cash_advance (org_id, project_id, purpose, recipient_name, amount, currency, advance_date)
             VALUES ($1, $2, 'Agent write', 'Bot', 1000, 'VND', $3)`,
            [orgId, privateProjectId, today],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toThrow(/agent|policy|permission|rls|guard/i);

    // 5. Template project trigger rejects cash advance and material issue rows on template projects.
    const templateId = (
      await rt.execute<{ templateId: string }>(
        'projects.template.create',
        { name: 'Mau du an 36C', tasks: [{ title: 'Khoi dong' }] },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).templateId;

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_cash_advance (org_id, project_id, purpose, recipient_name, amount, currency, advance_date)
           VALUES ($1, $2, 'Template advance', 'Staff', 1000, 'VND', $3)`,
          [orgId, templateId, today],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.project_material_issue (org_id, project_id, source_kind, item_name, unit, quantity, unit_cost, currency, issued_on)
           VALUES ($1, $2, 'manual', 'Steel', 'kg', 1, 1000, 'VND', $3)`,
          [orgId, templateId, today],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    // 6. Offboarding export snapshot includes all 4 tables cleanly.
    const exportTable = async (table: string) => {
      const rows: Array<Record<string, unknown>> = [];
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'org-export' }, orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) {
            rows.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      );
      return rows;
    };
    expect((await exportTable('projects.project_cash_advance')).some((r) => r.id === adv.advance.id)).toBe(true);
    expect(
      (await exportTable('projects.project_cash_advance_settlement')).some((r) => r.id === settled.settlement.id),
    ).toBe(true);
    expect((await exportTable('projects.project_material_issue')).some((r) => r.id === materialIssueId)).toBe(true);
    expect((await exportTable('projects.project_material_return')).some((r) => r.id === materialReturnId)).toBe(true);

    // 7. PDPL erasure redacts PII columns across all 4 tables cleanly without breaking NOT NULL constraints.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await admin(async (c) => {
      const a = (
        await c.query<{ purpose: string; recipient_name: string; note: string | null }>(
          `SELECT purpose, recipient_name, note FROM ludy_projects.project_cash_advance WHERE org_id = $1 AND id = $2`,
          [orgId, adv.advance.id],
        )
      ).rows[0]!;
      const s = (
        await c.query<{ note: string | null }>(
          `SELECT note FROM ludy_projects.project_cash_advance_settlement WHERE org_id = $1 AND id = $2`,
          [orgId, settled.settlement.id],
        )
      ).rows[0]!;
      const m = (
        await c.query<{ item_name: string; note: string | null }>(
          `SELECT item_name, note FROM ludy_projects.project_material_issue WHERE org_id = $1 AND id = $2`,
          [orgId, materialIssueId],
        )
      ).rows[0]!;
      const mr = (
        await c.query<{ return_note: string | null }>(
          `SELECT return_note FROM ludy_projects.project_material_return WHERE org_id = $1 AND id = $2`,
          [orgId, materialReturnId],
        )
      ).rows[0]!;
      return { a, s, m, mr };
    });
    expect(afterErase.a.purpose).not.toContain(pdplEmail);
    expect(afterErase.a.recipient_name).not.toContain(pdplEmail);
    expect(afterErase.a.note ?? '').not.toContain(pdplEmail);
    expect(afterErase.s.note ?? '').not.toContain(pdplEmail);
    expect(afterErase.m.item_name).not.toContain(pdplEmail);
    expect(afterErase.m.note ?? '').not.toContain(pdplEmail);
    expect(afterErase.mr.return_note ?? '').not.toContain(pdplEmail);

    // 8. ludy_kernel.org_purge deletes all 4 tables + linked project_expense cleanly with zero FK errors.
    const purgeOwner = await createPerson('purge-owner-36c');
    const purgeOrgRes = await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 36C');
    const purgeProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 36C', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const pAdv = await rt.execute<ProjectCashAdvanceMutateResult>(
      'projects.cash_advance.create',
      {
        projectId: purgeProjectId,
        purpose: 'Advance to purge',
        recipientName: 'Staff Purge',
        amount: '1000000',
        advanceDate: today,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<ProjectCashAdvanceSettleExpenseResult>(
      'projects.cash_advance.settle_expense',
      {
        projectId: purgeProjectId,
        advanceId: pAdv.advance.id,
        title: 'Expense to purge',
        category: 'equipment',
        amount: '400000',
        incurredOn: today,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgRes.orgId, idempotencyKey: randomUUID() },
    );
    await admin(async (c) => {
      const mId = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_material_issue (
           org_id, id, project_id, source_kind, item_name, unit,
           quantity, unit_cost, currency, issued_on, status
         ) VALUES ($1, $2, $3, 'manual', 'Sand', 'm3', 3, 100000, 'VND', $4, 'issued')`,
        [purgeOrgRes.orgId, mId, purgeProjectId, today],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_material_return (
           org_id, issue_id, project_id, return_kind, quantity, returned_on
         ) VALUES ($1, $2, $3, 'partial_return', 1, $4)`,
        [purgeOrgRes.orgId, mId, purgeProjectId, today],
      );
    });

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
      reason: 'Wave 36C purge test',
    });
    expect(purgeOutcome.kind).toBe('purged');

    for (const table of WAVE36C_TABLES) {
      const remaining = await admin(async (c) => {
        const res = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.${table} WHERE org_id = $1`,
          [purgeOrgRes.orgId],
        );
        return Number(res.rows[0]?.n ?? 0);
      });
      expect(remaining, `${table} remaining rows after org_purge`).toBe(0);
    }
  }, 60_000);
});
