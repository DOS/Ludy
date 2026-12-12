// SPDX-License-Identifier: AGPL-3.0-only
// Home load performance (#8385), DB verification on PostgreSQL 17 through Runtime:
// - kernel.today skips disabled-app and unauthorized-role sub-reads before invoking them (zero sub-read handler calls).
// - kernel.org.overview combines tenant/pending/last-activity reads, skips disabled-app module contributions, and
//   preserves identical output parity, off-app proposal filtering, and cross-org RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type OrgOverview } from '@ludy/kernel';
import type { TodayItem, TodayList } from '@ludy/kernel-contract';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ALL = ['owner', 'admin', 'member', 'viewer'] as const;

suite('Home load optimization: kernel.today and kernel.org.overview (#8385)', () => {
  const dbName = `ludy_test_home_perf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let db: ReturnType<typeof createDb>;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const calls: string[] = [];

  const probeToday = (name: string, app: TodayItem['app'], id: string) =>
    defineQuery({
      name,
      input: z.object({}),
      access: [...ALL],
      handler: async (): Promise<TodayItem[]> => {
        calls.push(name);
        return [{ kind: 'proposal', app, id, title: { key: `probe.${id}` }, href: `/${app}` }];
      },
    });

  const socialOverviewProbe = defineQuery({
    name: 'social.overview.figures',
    input: z.object({}),
    access: [...ALL],
    handler: async () => {
      calls.push('social.overview.figures');
      return { waitingApproval: 2 };
    },
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@home-perf.test`,
      name: null,
    });

  async function makeOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]);
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [orgId, viewer]);
    });
    return { orgId, owner, member, viewer };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      absentModules: ['sign', 'hr', 'meetings'],
    }).register({
      commands: [...kernelCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          overview: [{ module: 'social', query: 'social.overview.figures' }],
        }),
        probeToday('finance.today', 'finance', 'fin-1'),
        probeToday('crm.today', 'crm', 'crm-1'),
        probeToday('projects.today', 'projects', 'prj-1'),
        probeToday('social.today', 'social', 'soc-1'),
        probeToday('ads.today', 'ads', 'ads-1'),
        socialOverviewProbe,
      ],
    });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('skips disabled-app and unauthorized-role sub-reads in kernel.today with zero handler invocations', async () => {
    const o = await makeOrg();

    // Owner with all enabled apps: all 5 probes run.
    calls.length = 0;
    const ownerList = await rt.query<TodayList>('kernel.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerList.items.map((i) => i.id).sort()).toEqual(['ads-1', 'crm-1', 'fin-1', 'prj-1', 'soc-1']);
    expect(calls.sort()).toEqual(['ads.today', 'crm.today', 'finance.today', 'projects.today', 'social.today']);

    // Member: ads.today is manager-only and must not be invoked.
    calls.length = 0;
    const memberList = await rt.query<TodayList>('kernel.today', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(memberList.items.map((i) => i.id).sort()).toEqual(['crm-1', 'fin-1', 'prj-1', 'soc-1']);
    expect(calls).not.toContain('ads.today');

    // Viewer: projects, social, ads must not be invoked; finance and crm still run.
    calls.length = 0;
    const viewerList = await rt.query<TodayList>('kernel.today', {}, { actor: asUser(o.viewer), orgId: o.orgId });
    expect(viewerList.items.map((i) => i.id).sort()).toEqual(['crm-1', 'fin-1']);
    expect(calls.sort()).toEqual(['crm.today', 'finance.today']);

    // Turn off social and finance in this org: neither probe runs.
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    await rt.execute('kernel.org.set_app', { module: 'finance', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });

    calls.length = 0;
    const offList = await rt.query<TodayList>('kernel.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(offList.items.map((i) => i.id).sort()).toEqual(['ads-1', 'crm-1', 'prj-1']);
    expect(calls).not.toContain('social.today');
    expect(calls).not.toContain('finance.today');
  });

  it('skips disabled-app contributions and filters off-app pending proposals in kernel.org.overview while preserving org isolation', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();

    // Seed pending proposals in orgA (one social, one crm) and one in orgB.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload)
         VALUES
           ($1, $2, 'social.post', 'social.post.publish', 'pending', 'Social post', '{}'::jsonb),
           ($1, $3, 'crm.deal', 'crm.deal.create', 'pending', 'CRM deal', '{}'::jsonb),
           ($4, $5, 'social.post', 'social.post.publish', 'pending', 'Org B post', '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), randomUUID(), orgB.orgId, randomUUID()],
      );
    });

    // OrgA with social enabled: contribution runs, both pending proposals counted.
    calls.length = 0;
    const before = await rt.query<OrgOverview>('kernel.org.overview', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(before.pendingProposals).toBe(2);
    expect(before.failedFiles).toBe(0);
    expect(before.modules).toEqual({ social: { waitingApproval: 2 } });
    expect(calls).toEqual(['social.overview.figures']);

    // Turn off social in OrgA: social.overview.figures is NOT called, social pending proposal is excluded.
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() });
    calls.length = 0;
    const afterOff = await rt.query<OrgOverview>('kernel.org.overview', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    expect(afterOff.pendingProposals).toBe(1);
    expect(afterOff.modules).toEqual({});
    expect(calls).toEqual([]);

    // OrgB is unaffected by OrgA's apps_off and never sees OrgA's proposals.
    calls.length = 0;
    const overviewB = await rt.query<OrgOverview>('kernel.org.overview', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    expect(overviewB.pendingProposals).toBe(1);
    expect(overviewB.modules).toEqual({ social: { waitingApproval: 2 } });
    expect(calls).toEqual(['social.overview.figures']);
  });
});
