// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 42-2 (#14045):
//   - Flow starter template esign_post_seal_handoff_task on sign.envelope.completed
//   - Matches non-deposit, non-confidential completed sealed envelopes (R1 task + link-only notice, 0 AI)
//   - Strictly skips deposit envelopes, hr_contract, meeting_minutes, and retained_org_visible = false
//   - Enforces cross-org isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 42-2 esign_post_seal_handoff_task template (#14045)', () => {
  const dbName = `ludy_test_flows_w42_ps_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedCompletedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    sourceKind: string;
    retainedOrgVisible?: boolean;
    withDeposit?: boolean;
  }): Promise<string> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const sealedSha256 = randomUUID().replaceAll('-', '').padEnd(64, 'd').slice(0, 64);
    const storageKey = `org/${opts.orgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    return admin(async (c) => {
      const fileId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.file (
             org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
           ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
           RETURNING id`,
          [opts.orgId, `${opts.sourceKind}.pdf`, storageKey, generation, sha256, opts.userId],
        )
      ).rows[0]!.id;
      const envId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
             sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
           ) VALUES (
             $1, $2, 'completed', 'sequential', $3, $4, $5,
             $6, $7, $8, 'passed', 'sealed',
             $9, $10, $11, pg_catalog.now(), pg_catalog.now(), $12
           )
           RETURNING id`,
          [
            opts.orgId,
            opts.title,
            opts.sourceKind,
            isMinutes ? randomUUID() : null,
            fileId,
            storageKey,
            generation,
            sha256,
            sealedSha256,
            isMinutes ? (opts.retainedOrgVisible ?? false) : null,
            isMinutes ? [opts.userId] : null,
            opts.userId,
          ],
        )
      ).rows[0]!.id;
      if (opts.withDeposit) {
        await c.query(
          `INSERT INTO ludy_sign.envelope_deposit (
             org_id, envelope_id, amount, currency, memo_token, created_by, updated_by
           ) VALUES ($1, $2, 5000000, 'VND', $3, $4, $4)`,
          [opts.orgId, envId, `CK-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`, opts.userId],
        );
      }
      return envId;
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const parsed = new URL(ADMIN!);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...signCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w42-ps-test',
      subject: randomUUID(),
      email: 'w42-ps-a@example.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w42-ps-test',
      subject: randomUUID(),
      email: 'w42-ps-b@example.test',
      name: 'Owner B',
    });
    orgA = (await createOrg(app, asUser(ownerA), 'Cong ty W42-2 A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Cong ty W42-2 B')).orgId;
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('triggers handoff task and link-only notice only for non-deposit, non-confidential completed envelopes', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'esign_post_seal_handoff_task',
        enable: true,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.templateKey).toBe('esign_post_seal_handoff_task');
    expect(flow.triggerEvent).toBe('sign.envelope.completed');
    expect(flow.maxRisk).toBe('R1');
    expect(flow.steps.some((s) => s.kind === 'ai')).toBe(false);

    const dispatchEnvelope = (envelopeId: string, sourceKind: string) =>
      worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.completed',
          idempotencyKey: `env-${envelopeId}`,
          rawPayload: { envelopeId, sourceKind },
        },
        { orgId: orgA, actor: asSystem },
      );

    // 1. Eligible non-deposit, non-confidential envelope (NDA / service agreement).
    const secretTitle = 'Hop dong NDA mat bi khach hang XYZ';
    const eligibleEnvId = await seedCompletedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: secretTitle,
      sourceKind: 'standalone',
    });
    const okRes = await dispatchEnvelope(eligibleEnvId, 'standalone');
    expect(okRes.status).toBe('succeeded');
    expect(okRes.runId).toBeTruthy();

    // 2. Deposit envelope must be skipped (handled by deposit flow).
    const depositEnvId = await seedCompletedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Hop dong dat coc',
      sourceKind: 'crm_quote',
      withDeposit: true,
    });
    const depositRes = await dispatchEnvelope(depositEnvId, 'crm_quote');
    expect(depositRes.status).toBe('skipped');
    expect(depositRes.reasonCode).toBe('CONDITIONS_NOT_MET');

    // 3. HR contract must be skipped even for owner.
    const hrEnvId = await seedCompletedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT',
      sourceKind: 'hr_contract',
    });
    const hrRes = await dispatchEnvelope(hrEnvId, 'hr_contract');
    expect(hrRes.status).toBe('skipped');
    expect(hrRes.reasonCode).toBe('CONDITIONS_NOT_MET');

    // 4. Private meeting minutes (retained_org_visible = false) must be skipped even for creator/reader.
    const privMinEnvId = await seedCompletedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-PRIVATE-MINUTES',
      sourceKind: 'meeting_minutes',
      retainedOrgVisible: false,
    });
    const privMinRes = await dispatchEnvelope(privMinEnvId, 'meeting_minutes');
    expect(privMinRes.status).toBe('skipped');
    expect(privMinRes.reasonCode).toBe('CONDITIONS_NOT_MET');

    // 5. Org-visible meeting minutes must also be skipped (meeting_minutes is always confidential).
    const orgMinEnvId = await seedCompletedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ORG-MINUTES',
      sourceKind: 'meeting_minutes',
      retainedOrgVisible: true,
    });
    const orgMinRes = await dispatchEnvelope(orgMinEnvId, 'meeting_minutes');
    expect(orgMinRes.status).toBe('skipped');
    expect(orgMinRes.reasonCode).toBe('CONDITIONS_NOT_MET');

    // 6. Cross-org envelope must be blocked as RECORD_UNREADABLE.
    const otherOrgEnvId = await seedCompletedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'Org B sealed envelope',
      sourceKind: 'standalone',
    });
    const crossOrgRes = await dispatchEnvelope(otherOrgEnvId, 'standalone');
    expect(crossOrgRes.status).toBe('blocked');
    expect(crossOrgRes.reasonCode).toBe('RECORD_UNREADABLE');

    await admin(async (c) => {
      const tasks = (
        await c.query<{ title: string; description: string; tainted: boolean }>(
          `SELECT title, description, tainted FROM ludy_kernel.task WHERE org_id = $1`,
          [orgA],
        )
      ).rows;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.tainted).toBe(false);
      expect(tasks[0]!.title).toContain('standalone');
      expect(tasks[0]!.description).toContain(eligibleEnvId);
      expect(tasks[0]!.description).toContain('standalone');
      expect(tasks[0]!.title).not.toContain(secretTitle);
      expect(tasks[0]!.description).not.toContain(secretTitle);

      const notices = (
        await c.query<{ kind: string; detail: Record<string, unknown> }>(
          `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
          [orgA],
        )
      ).rows;
      expect(notices).toHaveLength(1);
      expect(Object.keys(notices[0]!.detail).sort()).toEqual(['flowId', 'runId']);
      const serialized = JSON.stringify(notices[0]!.detail);
      expect(serialized).not.toContain(eligibleEnvId);
      expect(serialized).not.toContain(secretTitle);
      expect(serialized).not.toContain('standalone');

      const aiSteps = (
        await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND execution_mode IN ('ai_executed', 'ai_fallback')`,
          [orgA, okRes.runId],
        )
      ).rows[0]!.n;
      expect(Number(aiSteps)).toBe(0);
    });
  });
});
