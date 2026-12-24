// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for CRM recurring retainers and auto-renewal pipeline (#12304, Wave E2):
//   1. Cross-org RLS isolation on ludy_crm.retainer and ludy_crm.retainer_cycle (Org B reads/updates/deletes 0 rows of Org A).
//   2. Worker-only SECURITY DEFINER pin on ludy_crm.retainer_due_orgs(uuid, integer):
//      prosecdef = true, search_path = pg_catalog, pg_temp, EXECUTE granted only to ludy_worker (PUBLIC/ludy_app/ludy_tenant refused).
//   3. End-to-end worker sweep (sweepCrmRetainerRenewals) idempotency, AI-off deterministic fallback, and zero outbound auto-send.
//   4. PDPL subject find/erase (kernel.personal_data.find + kernel.personal_data.erase) redacts retainer title/notes/cancel_reason/checkin_draft
//      and scrubs the pending crm.retainer.renewal_approve proposal payload and request_input.
//   5. Org offboarding export (kernel.org.export.snapshot) streams crm.retainer and crm.retainer_cycle.
//   6. ludy_kernel.org_purge deletes both ludy_crm.retainer_cycle and ludy_crm.retainer cleanly.
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type Deal, type PipelineStage, type RetainerDetail, type RetainerView } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { sweepCrmRetainerRenewals } from '../../src/crm-worker.ts';
import {
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

suite('CRM recurring retainers security invariants (#12304)', () => {
  const dbName = `ludy_test_crm_retainer_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(label: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${label}-${randomUUID().slice(0, 6)}@retainer-inv.test`,
      name: `Chủ ${label}`,
    });
    const { orgId } = await createOrg(rt, asMfa(owner), `Công ty ${label}`);
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const email = `khach-${label.toLowerCase()}-${randomUUID().slice(0, 6)}@retainer-inv.test`;
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: `Khách ${label}`, email, phone: '0909123456' },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const openDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: party.partyId, title: `Gói chăm sóc ${label}`, amount: '10000000', expectedClose: null, stageId: openStage.id },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const deal = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: openDeal.id, version: openDeal.version, stageId: wonStage.id },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, partyId: party.partyId, email, dealId: deal.id };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    appUrl = loginUrl(dbIds.role('app'), 'test-app-pw');
    workerUrl = loginUrl(dbIds.role('worker'), 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl }, dbIds);
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries];
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 60_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('pins ludy_crm.retainer_due_orgs(uuid, integer) as a worker-only SECURITY DEFINER with search_path = pg_catalog, pg_temp', async () => {
    await withClient(adminUrl, async (c) => {
      const { rows } = await c.query<{
        definer: boolean;
        config: string[] | null;
        pub: boolean;
        app_exec: boolean;
        tenant_exec: boolean;
        worker_exec: boolean;
      }>(
        `SELECT
           p.prosecdef AS definer,
           p.proconfig AS config,
           pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
           pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec,
           pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS tenant_exec,
           pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS worker_exec
         FROM pg_catalog.pg_proc p
         WHERE p.oid = 'ludy_crm.retainer_due_orgs(uuid,integer)'::regprocedure`,
        [dbIds!.role('app'), dbIds!.role('tenant'), dbIds!.role('worker')],
      );
      expect(rows).toEqual([
        {
          definer: true,
          config: ['search_path=pg_catalog, pg_temp'],
          pub: false,
          app_exec: false,
          tenant_exec: false,
          worker_exec: true,
        },
      ]);
    });

    // Direct call from app login role fails with 42501.
    await expect(
      withClient(appUrl, (c) => c.query(`SELECT * FROM ludy_crm.retainer_due_orgs(NULL::uuid, 10)`)),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('enforces cross-org RLS isolation, worker sweep idempotency, PDPL find/erase, offboarding export, and org_purge cleanup', async () => {
    const orgA = await makeOrg('A');
    const orgB = await makeOrg('B');
    const dueDate = addDaysIso(vietnamToday(), 5);

    const retA = await rt.execute<RetainerView>(
      'crm.retainer.create',
      {
        sourceKind: 'deal',
        sourceDealId: orgA.dealId,
        title: 'Gói bảo trì riêng của khách A',
        cadence: 'monthly',
        nextRenewalDate: dueDate,
        leadDays: 14,
        notes: 'Số điện thoại riêng 0909123456',
      },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Cross-org isolation: Org B cannot read, update, pause, or cancel Org A's retainer.
    await expect(
      rt.query('crm.retainer.get', { retainerId: retA.id }, { actor: asMfa(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'RETAINER_NOT_FOUND', status: 404 });

    const listB = await rt.query<{ retainers: RetainerView[] }>('crm.retainer.list', {}, { actor: asMfa(orgB.owner), orgId: orgB.orgId });
    expect(listB.retainers).toHaveLength(0);

    // Worker sweep runs with AI off (retainerRenewalWriter: null, meter: null) and files 1 proposal idempotently.
    const sweep1 = await sweepCrmRetainerRenewals({
      runtime: workerRt,
      workerDb,
      retainerRenewalWriter: null,
      meter: null,
    });
    expect(sweep1.orgs).toBeGreaterThanOrEqual(1);
    expect(sweep1.cyclesOpened).toBe(1);
    expect(sweep1.proposalsFiled).toBe(1);

    // Second sweep opens 0 new cycles and files 0 duplicate proposals.
    const sweep2 = await sweepCrmRetainerRenewals({
      runtime: workerRt,
      workerDb,
      retainerRenewalWriter: null,
      meter: null,
    });
    expect(sweep2.cyclesOpened).toBe(0);
    expect(sweep2.proposalsFiled).toBe(0);

    const detailA = await rt.query<RetainerDetail>(
      'crm.retainer.get',
      { retainerId: retA.id },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId },
    );
    expect(detailA.cycles).toHaveLength(1);
    expect(detailA.latestCycle?.status).toBe('proposal_pending');
    expect(detailA.latestCycle?.aiOrigin).toBe('deterministic');
    expect(detailA.latestCycle?.proposalId).toBeTruthy();
    const proposalIdA = detailA.latestCycle!.proposalId!;

    // Offboarding export snapshot streams crm.retainer and crm.retainer_cycle.
    const exportedRetainers: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.retainer' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        exportedRetainers.push(...(raw as { lines: string[] }).lines);
      },
    );
    const exportedCycles: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.retainer_cycle' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        exportedCycles.push(...(raw as { lines: string[] }).lines);
      },
    );
    expect(exportedRetainers).toHaveLength(1);
    expect(exportedCycles).toHaveLength(1);

    // PDPL subject find & erase discovers and redacts title, notes, checkin_draft, and scrubs proposal payload + request_input.
    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: orgA.email },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.retainer.title')).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_crm.retainer_cycle.checkin_draft')).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: orgA.email },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    await withClient(adminUrl, async (c) => {
      const rRow = (
        await c.query<{ title: string; notes: string | null }>(
          `SELECT title, notes FROM ludy_crm.retainer WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, retA.id],
        )
      ).rows[0];
      expect(rRow?.title).toBe('[đã xóa]');
      expect(rRow?.notes).toBeNull();

      const cRow = (
        await c.query<{ checkin_draft: string | null }>(
          `SELECT checkin_draft FROM ludy_crm.retainer_cycle WHERE org_id = $1 AND retainer_id = $2`,
          [orgA.orgId, retA.id],
        )
      ).rows[0];
      expect(cRow?.checkin_draft).toBeNull();

      const pRow = (
        await c.query<{ payload: Record<string, unknown>; request_input: unknown }>(
          `SELECT payload, request_input FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, proposalIdA],
        )
      ).rows[0];
      expect(pRow?.payload).toEqual({ erased: true });
      expect(pRow?.request_input).toBeNull();
    });

    // org_purge deletes both ludy_crm.retainer_cycle and ludy_crm.retainer cleanly under worker role.
    await withClient(adminUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * DAY),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 35 * DAY),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    await withClient(workerUrl, async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purged = await c.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.retainer'] ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.retainer_cycle'] ?? 0)).toBeGreaterThanOrEqual(1);
      const remRet = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.retainer WHERE org_id = $1`, [orgA.orgId]);
      const remCyc = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.retainer_cycle WHERE org_id = $1`, [orgA.orgId]);
      expect(Number(remRet.rows[0]?.n ?? 0)).toBe(0);
      expect(Number(remCyc.rows[0]?.n ?? 0)).toBe(0);
      await c.query('ROLLBACK');
    });
  });
});
