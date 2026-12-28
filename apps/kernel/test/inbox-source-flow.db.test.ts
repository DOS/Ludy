// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Ludy Flows source_flow_id attribution and filtering in kernel.inbox.list and kernel.inbox.get (#13542, Refs #13365).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { VOUCHER_KIND, type FlowView, type InboxDetail, type InboxItem } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('inbox source_flow_id attribution and filtering (#13542)', () => {
  const dbName = `ludy_test_flow_inbox_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let ownerId = '';
  let orgA = '';
  let orgB = '';
  let entityA = '';
  let entityB = '';

  const asOwner = () => ({ type: 'user' as const, userId: ownerId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function insertProposal(args: {
    orgId: string;
    legalEntityId: string;
    title: string;
    sourceFlowId?: string | null;
    sourceFlowRunId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal
           (id, org_id, legal_entity_id, kind, command, status, title, payload, revision, eligible_approvers, authors, source_flow_id, source_flow_run_id)
         VALUES ($1, $2, $3, $4, 'finance.voucher.record', 'pending', $5, '{}'::jsonb, 1, ARRAY[$6]::uuid[], '[]'::jsonb, $7, $8)`,
        [
          id,
          args.orgId,
          args.legalEntityId,
          VOUCHER_KIND,
          args.title,
          ownerId,
          args.sourceFlowId ?? null,
          args.sourceFlowRunId ?? null,
        ],
      );
    });
    return id;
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: 'flow-inbox-owner',
      email: 'flow-inbox-owner@ludy.test',
      name: 'Flow Owner',
    });
    ({ orgId: orgA } = await createOrg(rt, asOwner(), 'Flow Org A'));
    ({ orgId: orgB } = await createOrg(rt, asOwner(), 'Flow Org B'));

    await admin(async (c) => {
      const a = await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgA]);
      entityA = a.rows[0]!.id;
      const b = await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgB]);
      entityB = b.rows[0]!.id;
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns sourceFlow attribution, filters by sourceFlowId, omits fields when null, and isolates across orgs', async () => {
    const flowA = await rt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org A Deal Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
      },
      { orgId: orgA, actor: asOwner() },
    );
    const flowB = await rt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org B Deal Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
      },
      { orgId: orgB, actor: asOwner() },
    );

    const runAId = randomUUID();
    const flowPropA = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA,
      title: 'Flow A Proposal',
      sourceFlowId: flowA.id,
      sourceFlowRunId: runAId,
    });
    const plainPropA = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA,
      title: 'Plain Org A Proposal',
    });
    await insertProposal({
      orgId: orgB,
      legalEntityId: entityB,
      title: 'Flow B Proposal',
      sourceFlowId: flowB.id,
      sourceFlowRunId: randomUUID(),
    });

    // Unfiltered list returns both Org A proposals with sourceFlow* only on flow-originated row.
    const allA = await rt.query<InboxItem[]>('kernel.inbox.list', { status: 'pending' }, { orgId: orgA, actor: asOwner() });
    const rowFlowA = allA.find((item) => item.id === flowPropA);
    const rowPlainA = allA.find((item) => item.id === plainPropA);
    expect(rowFlowA?.sourceFlowId).toBe(flowA.id);
    expect(rowFlowA?.sourceFlowRunId).toBe(runAId);
    expect(rowFlowA?.sourceFlowName).toBe('Org A Deal Flow');
    expect(rowPlainA?.sourceFlowId).toBeUndefined();

    // Filtered list returns only matching flow's proposal.
    const filteredA = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { status: 'pending', sourceFlowId: flowA.id },
      { orgId: orgA, actor: asOwner() },
    );
    expect(filteredA.map((item) => item.id)).toEqual([flowPropA]);

    // fromFlowOnly returns only flow-originated proposals within the org (excluding manual proposals).
    const flowOnlyA = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { status: 'pending', fromFlowOnly: true },
      { orgId: orgA, actor: asOwner() },
    );
    expect(flowOnlyA.map((item) => item.id)).toEqual([flowPropA]);

    // Cross-org filter using Org B's flowId inside Org A returns empty list (zero leakage).
    const crossOrg = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { status: 'pending', sourceFlowId: flowB.id },
      { orgId: orgA, actor: asOwner() },
    );
    expect(crossOrg).toEqual([]);

    // Detail query returns matching sourceFlow attribution.
    const detail = await rt.query<InboxDetail>('kernel.inbox.get', { id: flowPropA }, { orgId: orgA, actor: asOwner() });
    expect(detail.sourceFlowId).toBe(flowA.id);
    expect(detail.sourceFlowRunId).toBe(runAId);
    expect(detail.sourceFlowName).toBe('Org A Deal Flow');
  });
});
