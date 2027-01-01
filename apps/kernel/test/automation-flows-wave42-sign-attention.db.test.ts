// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 42-3 (#14046):
//   - Scheduled trigger sign.envelope.attention_needed scanning:
//       (a) ludy_sign.envelope with status = 'declined', decline_acknowledged_at IS NULL,
//           within lookback window (default 14d)
//       (b) active envelopes ('sent' | 'in_progress') with open ludy_sign.envelope_change_request rows
//   - Starter template sign_declined_or_change_request_recovery (zero-setup R1 internal task +
//     link-only kernel.flow_notice, AI-off, zero auto-send, zero untrusted counterparty prose leaked)
//   - Deduplication by (envelopeId, reason, day/revision bucket) across repeated sweeps
//   - Strict exclusion of hr_contract, meeting_minutes, retained_org_visible = false, cross-org,
//     disabled sign app, entity-scoped flows/dry runs, and branch-scoped acting users
//   - Org export omission in EXPORT_TABLES ('kernel.automation_flow_run', 'kernel.automation_flow_step_run')
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLES,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowDryRunResult,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

const TOXIC_COMMENT = 'TOXIC-COUNTERPARTY-COMMENT-9988';
const TOXIC_CLAUSE = 'TOXIC-CLAUSE-EXCERPT-7766';
const TOXIC_AUTHOR = 'TOXIC-AUTHOR-LABEL-5544';
const SECRET_TITLE = 'SECRET-ENVELOPE-TITLE-3322';

suite('Wave 42-3 sign.envelope.attention_needed trigger and recovery template (#14046)', () => {
  const dbName = `ludy_test_sign_attn_w423_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let ownerB = '';
  let branchMemberA = '';
  let orgA = '';
  let orgB = '';
  let branchEntityA = '';

  let envDeclinedRecentId = '';
  let envDeclinedOldId = '';
  let envDeclinedAckedId = '';
  let envChangeReqOpenId = '';
  let envChangeReqClosedOnlyId = '';
  let envHrDeclinedId = '';
  let envHrChangeReqId = '';
  let envMinutesDeclinedId = '';
  let envMinutesPrivateCompletedId = '';
  let envOrgBDeclinedId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedPdfFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (
           org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
         ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
         RETURNING id`,
        [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
      ),
    );
    return { id: res.rows[0]!.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(
    c: pg.Client,
    opts: {
      orgId: string;
      userId: string;
      title: string;
      status: 'sent' | 'in_progress' | 'declined' | 'completed';
      sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
      file: SeededFile;
      declinedDaysAgo?: number;
      declineAcknowledged?: boolean;
      retainedOrgVisible?: boolean | null;
    },
  ): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompletedMinutes = isMinutes && opts.status === 'completed';
    const declinedAt =
      opts.status === 'declined'
        ? new Date(Date.now() - (opts.declinedDaysAgo ?? 1) * 86_400_000)
        : null;
    const declineAckAt =
      opts.status === 'declined' && opts.declineAcknowledged ? new Date() : null;
    const res = await c.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, declined_at,
         decline_acknowledged_at, decline_acknowledged_by, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, pg_catalog.now() - interval '20 days', $14,
         $15, $16, $17, $18
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        isMinutes ? randomUUID() : null,
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        opts.status === 'completed' ? 'sealed' : null,
        opts.status === 'completed' ? randomUUID().replaceAll('-', '').padEnd(64, 'e').slice(0, 64) : null,
        isCompletedMinutes ? (opts.retainedOrgVisible ?? false) : null,
        isCompletedMinutes ? [opts.userId] : null,
        declinedAt,
        declineAckAt,
        declineAckAt ? opts.userId : null,
        opts.status === 'completed' ? new Date() : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedSigner(c: pg.Client, orgId: string, envelopeId: string): Promise<string> {
    const res = await c.query<{ id: string }>(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
         delivery_mode, status
       ) VALUES (
         $1, $2, 'r1', 1, 'signer', 'Counterparty', 'Counterparty B', $3, 'email', 'viewed'
       )
       RETURNING id`,
      [orgId, envelopeId, `${randomUUID().slice(0, 8)}@counterparty.example.test`],
    );
    return res.rows[0]!.id;
  }

  async function seedChangeRequest(
    c: pg.Client,
    opts: {
      orgId: string;
      envelopeId: string;
      signerId: string;
      status: 'open' | 'addressed' | 'dismissed';
      createdDaysAgo?: number;
    },
  ): Promise<string> {
    const createdAt = new Date(Date.now() - (opts.createdDaysAgo ?? 0) * 86_400_000);
    const res = await c.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, author_label,
         status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, 2, $4, $5, $6, $7, $8, $8
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.envelopeId,
        opts.signerId,
        TOXIC_CLAUSE,
        TOXIC_COMMENT,
        TOXIC_AUTHOR,
        opts.status,
        createdAt,
      ],
    );
    return res.rows[0]!.id;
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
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
      issuer: 'sign-attn-w423-test',
      subject: randomUUID(),
      email: 'owner-a@attn423.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-attn-w423-test',
      subject: randomUUID(),
      email: 'owner-b@attn423.test',
      name: 'Owner B',
    });
    branchMemberA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-attn-w423-test',
      subject: randomUUID(),
      email: 'branch-a@attn423.test',
      name: 'Branch Member A',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Attention Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Attention Org B'));

    await admin(async (c) => {
      branchEntityA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Branch HCM', 'branch', $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA, branchMemberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, branchMemberA, branchEntityA, ownerA],
      );

      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );
    });

    const f1 = await seedPdfFile(orgA, ownerA, 'decl-recent');
    const f2 = await seedPdfFile(orgA, ownerA, 'decl-old');
    const f3 = await seedPdfFile(orgA, ownerA, 'decl-ack');
    const f4 = await seedPdfFile(orgA, ownerA, 'cr-open');
    const f5 = await seedPdfFile(orgA, ownerA, 'cr-closed');
    const f6 = await seedPdfFile(orgA, ownerA, 'hr-decl');
    const f7 = await seedPdfFile(orgA, ownerA, 'hr-cr');
    const f8 = await seedPdfFile(orgA, ownerA, 'min-decl');
    const f9 = await seedPdfFile(orgA, ownerA, 'min-priv');
    const fB = await seedPdfFile(orgB, ownerB, 'org-b-decl');

    await admin(async (c) => {
      envDeclinedRecentId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: SECRET_TITLE,
        status: 'declined',
        sourceKind: 'crm_quote',
        file: f1,
        declinedDaysAgo: 2,
      });
      envDeclinedOldId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Old declined envelope',
        status: 'declined',
        sourceKind: 'crm_quote',
        file: f2,
        declinedDaysAgo: 20,
      });
      envDeclinedAckedId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Acknowledged declined envelope',
        status: 'declined',
        sourceKind: 'crm_quote',
        file: f3,
        declinedDaysAgo: 1,
        declineAcknowledged: true,
      });
      envChangeReqOpenId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: SECRET_TITLE,
        status: 'in_progress',
        sourceKind: 'standalone',
        file: f4,
      });
      const crOpenSigner = await seedSigner(c, orgA, envChangeReqOpenId);
      await seedChangeRequest(c, {
        orgId: orgA,
        envelopeId: envChangeReqOpenId,
        signerId: crOpenSigner,
        status: 'open',
        createdDaysAgo: 2,
      });
      await seedChangeRequest(c, {
        orgId: orgA,
        envelopeId: envChangeReqOpenId,
        signerId: crOpenSigner,
        status: 'addressed',
        createdDaysAgo: 3,
      });

      envChangeReqClosedOnlyId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Resolved CR only',
        status: 'sent',
        sourceKind: 'standalone',
        file: f5,
      });
      const crClosedSigner = await seedSigner(c, orgA, envChangeReqClosedOnlyId);
      await seedChangeRequest(c, {
        orgId: orgA,
        envelopeId: envChangeReqClosedOnlyId,
        signerId: crClosedSigner,
        status: 'dismissed',
        createdDaysAgo: 1,
      });

      envHrDeclinedId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-DECLINED',
        status: 'declined',
        sourceKind: 'hr_contract',
        file: f6,
        declinedDaysAgo: 1,
      });
      envHrChangeReqId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-CR',
        status: 'sent',
        sourceKind: 'hr_contract',
        file: f7,
      });
      const hrSigner = await seedSigner(c, orgA, envHrChangeReqId);
      await seedChangeRequest(c, {
        orgId: orgA,
        envelopeId: envHrChangeReqId,
        signerId: hrSigner,
        status: 'open',
        createdDaysAgo: 1,
      });

      envMinutesDeclinedId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MINUTES-DECLINED',
        status: 'declined',
        sourceKind: 'meeting_minutes',
        file: f8,
        declinedDaysAgo: 1,
      });
      envMinutesPrivateCompletedId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MINUTES-PRIVATE',
        status: 'completed',
        sourceKind: 'meeting_minutes',
        file: f9,
        retainedOrgVisible: false,
      });

      envOrgBDeclinedId = await seedEnvelope(c, {
        orgId: orgB,
        userId: ownerB,
        title: 'ORG-B-DECLINED',
        status: 'declined',
        sourceKind: 'crm_quote',
        file: fB,
        declinedDaysAgo: 1,
      });
    });
  });

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('installs template, dispatches link-only R1 recovery without leaking prose, dedupes, and omits runs from org export', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.envelope.attention_needed');
    expect(EXPORT_TABLES['kernel.automation_flow_run'].from).toContain('sign.envelope.attention_needed');
    expect(EXPORT_TABLES['kernel.automation_flow_step_run'].from).toContain('sign.envelope.attention_needed');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'sign_declined_or_change_request_recovery', enable: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('sign.envelope.attention_needed');
    expect(flow.maxRisk).toBe('R1');

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const candidateIds = sweep.candidates.map((c) => c.rawPayload.envelopeId);
    expect(candidateIds).toContain(envDeclinedRecentId);
    expect(candidateIds).toContain(envChangeReqOpenId);
    expect(candidateIds).not.toContain(envDeclinedOldId);
    expect(candidateIds).not.toContain(envDeclinedAckedId);
    expect(candidateIds).not.toContain(envChangeReqClosedOnlyId);
    expect(candidateIds).not.toContain(envHrDeclinedId);
    expect(candidateIds).not.toContain(envHrChangeReqId);
    expect(candidateIds).not.toContain(envMinutesDeclinedId);
    expect(candidateIds).not.toContain(envMinutesPrivateCompletedId);
    expect(candidateIds).not.toContain(envOrgBDeclinedId);

    // Zero untrusted counterparty prose or titles in candidates.
    const serializedCandidates = JSON.stringify(sweep.candidates);
    expect(serializedCandidates).not.toContain(TOXIC_COMMENT);
    expect(serializedCandidates).not.toContain(TOXIC_CLAUSE);
    expect(serializedCandidates).not.toContain(TOXIC_AUTHOR);
    expect(serializedCandidates).not.toContain(SECRET_TITLE);

    const crCand = sweep.candidates.find((c) => c.rawPayload.envelopeId === envChangeReqOpenId)!;
    const declinedCand = sweep.candidates.find((c) => c.rawPayload.envelopeId === envDeclinedRecentId)!;
    expect(crCand.rawPayload.reason).toBe('change_request_open');
    expect(crCand.rawPayload.openChangeRequestCount).toBe(1);
    expect(declinedCand.rawPayload.reason).toBe('declined');
    expect(declinedCand.rawPayload.openChangeRequestCount).toBe(0);

    for (const cand of [declinedCand, crCand]) {
      const dispatched = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: {
            ...cand.rawPayload,
            comment: TOXIC_COMMENT,
            clauseExcerpt: TOXIC_CLAUSE,
            authorLabel: TOXIC_AUTHOR,
            title: SECRET_TITLE,
          },
          idempotencyKey: cand.idempotencyKey,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(dispatched.status).toBe('succeeded');
      expect(dispatched.proposalsEnqueued).toHaveLength(0);
    }

    // Verify tasks and link-only notifications leak zero toxic counterparty prose or titles.
    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(2);
      const taskBlob = JSON.stringify(tasks.rows);
      expect(taskBlob).toContain(envDeclinedRecentId);
      expect(taskBlob).toContain(envChangeReqOpenId);
      expect(taskBlob).not.toContain(TOXIC_COMMENT);
      expect(taskBlob).not.toContain(TOXIC_CLAUSE);
      expect(taskBlob).not.toContain(TOXIC_AUTHOR);
      expect(taskBlob).not.toContain(SECRET_TITLE);

      const notices = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
        [orgA],
      );
      expect(notices.rows.length).toBeGreaterThanOrEqual(2);
      for (const row of notices.rows) {
        expect(Object.keys(row.detail).sort()).toEqual(['flowId', 'runId']);
      }

      // Org export SQL omits sign.envelope.attention_needed runs and step runs.
      const exportedRuns = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_run'].from} er
         WHERE er.org_id = $1 AND er.trigger_event_type = 'sign.envelope.attention_needed'`,
        [orgA],
      );
      expect(Number(exportedRuns.rows[0]!.cnt)).toBe(0);

      const exportedSteps = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_step_run'].from} es
         WHERE es.org_id = $1`,
        [orgA],
      );
      expect(Number(exportedSteps.rows[0]!.cnt)).toBe(0);
    });

    // Second sweep deduplicates both envelopes cleanly.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweep2.candidates).toEqual([]);

    // Unrelated envelope.version bumps must NOT re-fire an already-dispatched change request.
    await admin((c) =>
      c.query(
        `UPDATE ludy_sign.envelope SET version = version + 1 WHERE org_id = $1 AND id = $2`,
        [orgA, envChangeReqOpenId],
      ),
    );
    const sweepAfterVersionBump = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepAfterVersionBump.candidates).toEqual([]);

    // Same-UTC-day follow-up revision: resolve A then open B on the exact same UTC day -> fires once.
    // Anchor timestamps to yesterday 12:00 UTC so tests are always in the past and never cross midnight.
    const sameDayBaseMs = Date.UTC(
      new Date().getUTCFullYear(),
      new Date().getUTCMonth(),
      new Date().getUTCDate() - 1,
      12,
      0,
      0,
      0,
    );
    let signerId = '';
    let crAId = '';
    let crBId = '';
    let crCId = '';
    const insertCrAt = async (tsMs: number): Promise<string> =>
      admin(async (c) => {
        const res = await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope_change_request (
             org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, author_label,
             status, created_at, updated_at
           ) VALUES ($1, $2, $3, 2, $4, $5, $6, 'open', $7, $7)
           RETURNING id`,
          [orgA, envChangeReqOpenId, signerId, TOXIC_CLAUSE, TOXIC_COMMENT, TOXIC_AUTHOR, new Date(tsMs)],
        );
        return res.rows[0]!.id;
      });

    await admin(async (c) => {
      const signerRow = await c.query<{ id: string }>(
        `SELECT id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 LIMIT 1`,
        [orgA, envChangeReqOpenId],
      );
      signerId = signerRow.rows[0]!.id;
    });

    crAId = await insertCrAt(sameDayBaseMs);
    const sweepA = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepA.candidates).toHaveLength(1);
    const candA = sweepA.candidates[0]!;
    expect(candA.rawPayload.envelopeId).toBe(envChangeReqOpenId);
    expect(candA.idempotencyKey).not.toBe(crCand.idempotencyKey);
    const dispatchA = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candA.triggerEventId,
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: candA.rawPayload,
        idempotencyKey: candA.idempotencyKey,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatchA.status).toBe('succeeded');

    // Resolve A and open B 5 seconds later on the same UTC day -> exactly one new candidate.
    await admin((c) =>
      c.query(
        `UPDATE ludy_sign.envelope_change_request SET status = 'addressed' WHERE org_id = $1 AND id = $2`,
        [orgA, crAId],
      ),
    );
    crBId = await insertCrAt(sameDayBaseMs + 5_000);
    const sweepB = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepB.candidates).toHaveLength(1);
    const candB = sweepB.candidates[0]!;
    expect(candB.rawPayload.envelopeId).toBe(envChangeReqOpenId);
    expect(candB.rawPayload.openChangeRequestCount).toBe(2);
    expect(candB.idempotencyKey).not.toBe(candA.idempotencyKey);
    const dispatchB = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candB.triggerEventId,
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: candB.rawPayload,
        idempotencyKey: candB.idempotencyKey,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatchB.status).toBe('succeeded');

    // Open C (newer than B), dispatch C, then dismiss ONLY C leaving B open -> zero false re-alerts.
    crCId = await insertCrAt(sameDayBaseMs + 10_000);
    expect(crCId).not.toBe(crBId);
    const sweepC = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepC.candidates).toHaveLength(1);
    const candC = sweepC.candidates[0]!;
    expect(candC.rawPayload.openChangeRequestCount).toBe(3);
    expect(candC.idempotencyKey).not.toBe(candB.idempotencyKey);
    const dispatchC = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candC.triggerEventId,
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: candC.rawPayload,
        idempotencyKey: candC.idempotencyKey,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatchC.status).toBe('succeeded');

    await admin((c) =>
      c.query(
        `UPDATE ludy_sign.envelope_change_request SET status = 'dismissed' WHERE org_id = $1 AND id = $2`,
        [orgA, crCId],
      ),
    );
    const sweepAfterDismissNewest = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepAfterDismissNewest.candidates).toEqual([]);

    // Direct dispatch of confidential, cross-org, acknowledged, closed-CR, or invalid-reason rows fails closed.
    const blockedCases: Array<{ envelopeId: string; reason: string; tag: string }> = [
      { envelopeId: envHrDeclinedId, reason: 'declined', tag: 'hr-decl' },
      { envelopeId: envHrChangeReqId, reason: 'change_request_open', tag: 'hr-cr' },
      { envelopeId: envMinutesDeclinedId, reason: 'declined', tag: 'min-decl' },
      { envelopeId: envMinutesPrivateCompletedId, reason: 'declined', tag: 'min-priv' },
      { envelopeId: envOrgBDeclinedId, reason: 'declined', tag: 'org-b' },
      { envelopeId: envDeclinedAckedId, reason: 'declined', tag: 'acked' },
      { envelopeId: envChangeReqClosedOnlyId, reason: 'change_request_open', tag: 'closed-cr' },
      { envelopeId: envDeclinedRecentId, reason: 'bad_reason', tag: 'bad-reason' },
    ];
    for (const tc of blockedCases) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: { envelopeId: tc.envelopeId, reason: tc.reason },
          idempotencyKey: `attn-blocked:${tc.tag}:${tc.envelopeId}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status, tc.tag).toBe('blocked');
      expect(blocked.reasonCode, tc.tag).toBe('RECORD_UNREADABLE');
    }

    // Dry run returns only eligible non-confidential rows with zero toxic prose.
    const dryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dryIds = dryRun.samples.map((s) => s.summary.envelopeId);
    expect(dryIds).toContain(envDeclinedRecentId);
    expect(dryIds).toContain(envChangeReqOpenId);
    expect(dryIds).not.toContain(envHrDeclinedId);
    expect(dryIds).not.toContain(envMinutesDeclinedId);
    expect(dryIds).not.toContain(envOrgBDeclinedId);
    expect(JSON.stringify(dryRun)).not.toContain(TOXIC_COMMENT);
    expect(JSON.stringify(dryRun)).not.toContain(TOXIC_CLAUSE);
    expect(JSON.stringify(dryRun)).not.toContain(SECRET_TITLE);
  });

  it('fails closed for entity-scoped flows, entity-scoped dry runs, branch-scoped actors, and disabled sign app', async () => {
    const entityDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.attention_needed',
        legalEntityId: branchEntityA,
        limit: 20,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(entityDryRun.checked).toBe(0);
    expect(entityDryRun.samples).toEqual([]);

    const scopedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Scoped attention flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.attention_needed',
        legalEntityId: branchEntityA,
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute('kernel.flow.enable', { flowId: scopedFlow.id }, { actor: asUser(ownerA), orgId: orgA });
    const scopedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: scopedFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedSweep.candidates).toEqual([]);

    // Branch-scoped acting user fails closed even on an org-wide flow.
    const branchFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Branch actor attention flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.attention_needed',
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.automation_flow
         SET status = 'enabled', enabled_by = $2, enabled_at = pg_catalog.now()
         WHERE org_id = $1 AND id = $3`,
        [orgA, branchMemberA, branchFlow.id],
      ),
    );
    const branchSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: branchFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(branchSweep.candidates).toEqual([]);

    // flowScheduleCandidates fails closed on !actorCtx.wholeOrg; flowDispatch fails closed at
    // checkLiveActor (ACTOR_REVOKED because branchMemberA is a member, not owner/admin).
    const branchDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: branchFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: { envelopeId: envDeclinedRecentId, reason: 'declined' },
        idempotencyKey: `attn-branch-dispatch:${envDeclinedRecentId}`,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(branchDispatch.status).toBe('blocked');
    expect(branchDispatch.reasonCode).toBe('ACTOR_REVOKED');

    // Disabling the sign app fails closed on both sweep and direct dispatch.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
        [orgA],
      ),
    );
    try {
      const offFlow = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: 'Sign off attention flow',
          triggerType: 'schedule',
          triggerEvent: 'sign.envelope.attention_needed',
          steps: [
            {
              id: 'notify',
              kind: 'action',
              actionType: 'kernel.notification.dispatch',
              config: { kind: 'kernel.flow_notice' },
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.automation_flow
           SET status = 'enabled', enabled_by = $2, enabled_at = pg_catalog.now()
           WHERE org_id = $1 AND id = $3`,
          [orgA, ownerA, offFlow.id],
        ),
      );
      const offSweep = await worker.execute<FlowScheduleCandidatesResult>(
        'kernel.flow.schedule_candidates',
        { flowId: offFlow.id, limit: 25 },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(offSweep.candidates).toEqual([]);

      const offDispatch = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: offFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: { envelopeId: envDeclinedRecentId, reason: 'declined' },
          idempotencyKey: `attn-sign-off:${envDeclinedRecentId}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(offDispatch.status).toBe('skipped');
      expect(offDispatch.reasonCode).toBe('MODULE_DISABLED');

      const offDryRun = await app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        { flowId: offFlow.id, limit: 20 },
        { actor: asUser(ownerA), orgId: orgA },
      );
      expect(offDryRun.checked).toBe(0);
      expect(offDryRun.samples).toEqual([]);
    } finally {
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'sign') WHERE org_id = $1`,
          [orgA],
        ),
      );
    }
  });

  it('Wave 43-2 detects stuck_viewed (>=48h), isolates declined/CR recovery, and runs AI-off nudge template (#14061)', async () => {
    const fStuck72 = await seedPdfFile(orgA, ownerA, 'stuck-72h');
    const fStuckMulti = await seedPdfFile(orgA, ownerA, 'stuck-multi');
    const fStuck30 = await seedPdfFile(orgA, ownerA, 'stuck-30h');
    const fStuckCc = await seedPdfFile(orgA, ownerA, 'stuck-cc');
    const fStuckPending = await seedPdfFile(orgA, ownerA, 'stuck-pending');
    const fStuckHr = await seedPdfFile(orgA, ownerA, 'stuck-hr');
    const fStuckMin = await seedPdfFile(orgA, ownerA, 'stuck-min');
    const fStuckOrgB = await seedPdfFile(orgB, ownerB, 'stuck-org-b');

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const insertSignerWithView = async (
      c: pg.Client,
      opts: {
        orgId: string;
        envelopeId: string;
        roleKey: string;
        routingOrder: number;
        signerRole: 'signer' | 'cc';
        status: 'viewed' | 'pending' | 'signed';
        viewedAt: Date | null;
      },
    ): Promise<string> => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
           delivery_mode, status, viewed_at
         ) VALUES (
           $1, $2, $3, $4, $5, 'Counterparty', $6, $7, 'email', $8, $9
         )
         RETURNING id`,
        [
          opts.orgId,
          opts.envelopeId,
          opts.roleKey,
          opts.routingOrder,
          opts.signerRole,
          TOXIC_AUTHOR,
          `${randomUUID().slice(0, 8)}@counterparty.example.test`,
          opts.status,
          opts.viewedAt,
        ],
      );
      return res.rows[0]!.id;
    };

    let envStuck72Id = '';
    let envStuckMultiId = '';
    let multiSigner1Id = '';
    let envStuck30Id = '';
    let envStuckCcId = '';
    let envStuckPendingId = '';
    let envStuckHrId = '';
    let envStuckMinId = '';
    let envStuckOrgBId = '';

    await admin(async (c) => {
      envStuck72Id = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: SECRET_TITLE,
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fStuck72,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuck72Id,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(72),
      });

      // Multi-signer envelope: signer 1 viewed 120h ago (day D-5), signer 2 viewed 56h ago (day D-2/D-3).
      envStuckMultiId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: SECRET_TITLE,
        status: 'in_progress',
        sourceKind: 'standalone',
        file: fStuckMulti,
      });
      multiSigner1Id = await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckMultiId,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(120),
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckMultiId,
        roleKey: 'r2',
        routingOrder: 2,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(56),
      });

      // Negative cases: <48h, CC signer, pending status, hr_contract, meeting_minutes, cross-org.
      envStuck30Id = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Viewed 30h ago',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fStuck30,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuck30Id,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(30),
      });

      envStuckCcId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'CC viewed 72h ago',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fStuckCc,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckCcId,
        roleKey: 'cc1',
        routingOrder: 1,
        signerRole: 'cc',
        status: 'viewed',
        viewedAt: hoursAgo(72),
      });

      envStuckPendingId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Pending signer with viewed_at',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fStuckPending,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckPendingId,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'pending',
        viewedAt: hoursAgo(72),
      });

      envStuckHrId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-STUCK',
        status: 'sent',
        sourceKind: 'hr_contract',
        file: fStuckHr,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckHrId,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(72),
      });

      envStuckMinId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MIN-STUCK',
        status: 'sent',
        sourceKind: 'meeting_minutes',
        file: fStuckMin,
      });
      await insertSignerWithView(c, {
        orgId: orgA,
        envelopeId: envStuckMinId,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(72),
      });

      envStuckOrgBId = await seedEnvelope(c, {
        orgId: orgB,
        userId: ownerB,
        title: 'ORG-B-STUCK',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fStuckOrgB,
      });
      await insertSignerWithView(c, {
        orgId: orgB,
        envelopeId: envStuckOrgBId,
        roleKey: 'r1',
        routingOrder: 1,
        signerRole: 'signer',
        status: 'viewed',
        viewedAt: hoursAgo(72),
      });
    });

    // Free scheduled-flow slots created by earlier tests in this suite (MAX_SCHEDULED_FLOWS_PER_ORG = 10).
    let recoveryFlowId = '';
    await admin(async (c) => {
      const existing = await c.query<{ id: string; template_key: string | null }>(
        `SELECT id, template_key FROM ludy_kernel.automation_flow
         WHERE org_id = $1 AND status = 'enabled' AND trigger_type = 'schedule'`,
        [orgA],
      );
      for (const row of existing.rows) {
        if (row.template_key === 'sign_declined_or_change_request_recovery') {
          recoveryFlowId = row.id;
        } else {
          await c.query(
            `UPDATE ludy_kernel.automation_flow SET status = 'archived' WHERE org_id = $1 AND id = $2`,
            [orgA, row.id],
          );
        }
      }
    });
    expect(recoveryFlowId.length).toBeGreaterThan(0);

    // 1. Existing Wave 42-3 recovery flow must NOT emit, dry-run, or dispatch stuck_viewed.
    const recoverySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: recoveryFlowId, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(recoverySweep.candidates.some((c) => c.rawPayload.reason === 'stuck_viewed')).toBe(false);

    const recoveryDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: recoveryFlowId, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(recoveryDryRun.samples.some((s) => s.summary.reason === 'stuck_viewed')).toBe(false);

    const recoveryDirectStuck = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: recoveryFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: { envelopeId: envStuck72Id, reason: 'stuck_viewed' },
        idempotencyKey: `recovery-skip-stuck:${envStuck72Id}`,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(recoveryDirectStuck.status).toBe('skipped');
    expect(recoveryDirectStuck.reasonCode).toBe('CONDITIONS_NOT_MET');

    // Simulate a legacy pre-43-2 installed recovery flow with EMPTY conditions -> still skips stuck_viewed.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.automation_flow
         SET conditions = '{"combinator":"and","rules":[]}'::jsonb
         WHERE org_id = $1 AND id = $2`,
        [orgA, recoveryFlowId],
      ),
    );
    try {
      const legacySweep = await worker.execute<FlowScheduleCandidatesResult>(
        'kernel.flow.schedule_candidates',
        { flowId: recoveryFlowId, limit: 25 },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(legacySweep.candidates.some((c) => c.rawPayload.reason === 'stuck_viewed')).toBe(false);
      const legacyDirectStuck = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: recoveryFlowId,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: { envelopeId: envStuck72Id, reason: 'stuck_viewed' },
          idempotencyKey: `legacy-skip-stuck:${envStuck72Id}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(legacyDirectStuck.status).toBe('skipped');
      expect(legacyDirectStuck.reasonCode).toBe('CONDITIONS_NOT_MET');
    } finally {
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.automation_flow
           SET conditions = '{"combinator":"and","rules":[{"kind":"rule","field":"envelope.reason","op":"in","value":["declined","change_request_open"]}]}'::jsonb
           WHERE org_id = $1 AND id = $2`,
          [orgA, recoveryFlowId],
        ),
      );
    }

    // 2. Install Wave 43-2 sign_stuck_viewed_nudge template and verify sweep, isolation, AI-off draft & dedupe.
    const nudgeFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'sign_stuck_viewed_nudge', enable: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(nudgeFlow.status).toBe('enabled');
    expect(nudgeFlow.triggerEvent).toBe('sign.envelope.attention_needed');
    expect(nudgeFlow.maxRisk).toBe('R1');
    expect(nudgeFlow.conditions).toEqual({
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'envelope.reason', op: 'eq', value: 'stuck_viewed' }],
    });

    const nudgeSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: nudgeFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const nudgeIds = nudgeSweep.candidates.map((c) => c.rawPayload.envelopeId);
    expect(nudgeIds).toContain(envStuck72Id);
    expect(nudgeIds).toContain(envStuckMultiId);
    expect(nudgeIds).not.toContain(envDeclinedRecentId);
    expect(nudgeIds).not.toContain(envChangeReqOpenId);
    expect(nudgeIds).not.toContain(envStuck30Id);
    expect(nudgeIds).not.toContain(envStuckCcId);
    expect(nudgeIds).not.toContain(envStuckPendingId);
    expect(nudgeIds).not.toContain(envStuckHrId);
    expect(nudgeIds).not.toContain(envStuckMinId);
    expect(nudgeIds).not.toContain(envStuckOrgBId);
    expect(nudgeSweep.candidates.every((c) => c.rawPayload.reason === 'stuck_viewed')).toBe(true);
    expect(JSON.stringify(nudgeSweep.candidates)).not.toContain(TOXIC_AUTHOR);
    expect(JSON.stringify(nudgeSweep.candidates)).not.toContain(SECRET_TITLE);

    for (const cand of nudgeSweep.candidates) {
      const dispatched = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: nudgeFlow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: {
            ...cand.rawPayload,
            comment: TOXIC_COMMENT,
            clauseExcerpt: TOXIC_CLAUSE,
            authorLabel: TOXIC_AUTHOR,
            title: SECRET_TITLE,
            email: 'leak@counterparty.example.test',
          },
          idempotencyKey: cand.idempotencyKey,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(dispatched.status).toBe('succeeded');
      expect(dispatched.proposalsEnqueued).toHaveLength(0);
    }

    // Verify AI-off deterministic Vietnamese fallback, R1 task content, link-only notice, and zero leaks.
    await admin(async (c) => {
      const aiSteps = await c.query<{
        execution_mode: string;
        tainted_output: boolean;
        output_summary: Record<string, unknown>;
      }>(
        `SELECT s.execution_mode, s.tainted_output, s.output_summary
         FROM ludy_kernel.automation_flow_step_run s
         JOIN ludy_kernel.automation_flow_run r
           ON r.org_id = s.org_id AND r.id = s.run_id
         WHERE r.org_id = $1 AND r.flow_id = $2 AND s.action_type = 'ai.draft'`,
        [orgA, nudgeFlow.id],
      );
      expect(aiSteps.rows).toHaveLength(2);
      for (const row of aiSteps.rows) {
        expect(row.execution_mode).toBe('ai_fallback');
        expect(row.tainted_output).toBe(false);
        expect(String(row.output_summary.subject ?? '')).toContain('Nhắc nhẹ hồ sơ eSign đã xem chưa ký');
        expect(String(row.output_summary.body ?? '')).toContain('KHÔNG tự động gửi');
        expect(String(row.output_summary.body ?? '')).not.toContain('Ludy Flow deterministic fallback');
      }

      const nudgeTasks = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task
         WHERE org_id = $1 AND (description LIKE $2 OR description LIKE $3)`,
        [orgA, `%${envStuck72Id}%`, `%${envStuckMultiId}%`],
      );
      expect(nudgeTasks.rows).toHaveLength(2);
      const taskBlob = JSON.stringify(nudgeTasks.rows);
      expect(taskBlob).toContain('Nhắc nhẹ hồ sơ eSign đã xem chưa ký');
      expect(taskBlob).toContain('KHÔNG tự động gửi');
      expect(taskBlob).not.toContain(TOXIC_COMMENT);
      expect(taskBlob).not.toContain(TOXIC_CLAUSE);
      expect(taskBlob).not.toContain(TOXIC_AUTHOR);
      expect(taskBlob).not.toContain(SECRET_TITLE);
      expect(taskBlob).not.toContain('leak@counterparty.example.test');
    });

    // Repeated sweep deduplicates cleanly.
    const nudgeSweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: nudgeFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(nudgeSweep2.candidates).toEqual([]);

    // When oldest stuck signer signs on multi-signer envelope, MIN(viewed_at) moves to signer 2's day bucket.
    await admin((c) =>
      c.query(
        `UPDATE ludy_sign.signer SET status = 'signed', signed_at = pg_catalog.now()
         WHERE org_id = $1 AND id = $2`,
        [orgA, multiSigner1Id],
      ),
    );
    const nudgeSweepAfterSign = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: nudgeFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(nudgeSweepAfterSign.candidates).toHaveLength(1);
    expect(nudgeSweepAfterSign.candidates[0]!.rawPayload.envelopeId).toBe(envStuckMultiId);
    expect(nudgeSweepAfterSign.candidates[0]!.rawPayload.reason).toBe('stuck_viewed');

    // Direct dispatch of ineligible/confidential/cross-org stuck_viewed rows fails closed.
    const blockedStuckIds = [envStuck30Id, envStuckCcId, envStuckPendingId, envStuckHrId, envStuckMinId, envStuckOrgBId];
    for (const badEnvId of blockedStuckIds) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: nudgeFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.attention_needed',
          rawPayload: { envelopeId: badEnvId, reason: 'stuck_viewed' },
          idempotencyKey: `stuck-blocked:${badEnvId}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status, badEnvId).toBe('blocked');
      expect(blocked.reasonCode, badEnvId).toBe('RECORD_UNREADABLE');
    }

    // Dry run returns only eligible stuck_viewed samples with zero toxic prose.
    const nudgeDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: nudgeFlow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const nudgeDryIds = nudgeDryRun.samples.map((s) => s.summary.envelopeId);
    expect(nudgeDryIds).toContain(envStuck72Id);
    expect(nudgeDryIds).toContain(envStuckMultiId);
    expect(nudgeDryIds).not.toContain(envDeclinedRecentId);
    expect(nudgeDryIds).not.toContain(envStuck30Id);
    expect(nudgeDryIds).not.toContain(envStuckCcId);
    expect(nudgeDryIds).not.toContain(envStuckHrId);
    expect(nudgeDryIds).not.toContain(envStuckMinId);
    expect(nudgeDryIds).not.toContain(envStuckOrgBId);
    expect(JSON.stringify(nudgeDryRun)).not.toContain(TOXIC_AUTHOR);
    expect(JSON.stringify(nudgeDryRun)).not.toContain(SECRET_TITLE);
  });

  it('paginates stuck_viewed candidates and evaluates conditions before recording dedup run keys (#14178)', async () => {
    // Archive existing scheduled flows in orgA to stay under MAX_SCHEDULED_FLOWS_PER_ORG.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.automation_flow SET status = 'archived'
         WHERE org_id = $1 AND status = 'enabled' AND trigger_type = 'schedule'`,
        [orgA],
      ),
    );

    const thresholdFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Stuck Viewed 3d Threshold Test',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.attention_needed',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'envelope.reason', op: 'eq', value: 'stuck_viewed' },
            { kind: 'rule', field: 'envelope.daysSinceEvent', op: 'gte', value: 3 },
          ],
        },
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: thresholdFlow.id },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    // Seed 26 newer ineligible stuck_viewed envelopes (~50h -> daysSinceEvent = 2) so they
    // precede older qualifying envelopes in ORDER BY event_at DESC.
    const ineligibleIds: string[] = [];
    const targetFile = await seedPdfFile(orgA, ownerA, 'stuck-threshold-target');
    let qualifyingId = '';
    for (let i = 0; i < 26; i += 1) {
      const f = await seedPdfFile(orgA, ownerA, `stuck-ineligible-${i}`);
      await admin(async (c) => {
        const envId = await seedEnvelope(c, {
          orgId: orgA,
          userId: ownerA,
          title: `Ineligible ${i}`,
          status: 'sent',
          sourceKind: 'crm_quote',
          file: f,
        });
        ineligibleIds.push(envId);
        await c.query(
          `INSERT INTO ludy_sign.signer (
             org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
             delivery_mode, status, viewed_at
           ) VALUES ($1, $2, 'r1', 1, 'signer', 'Counterparty', 'Test', $3, 'email', 'viewed', $4)`,
          [orgA, envId, `${randomUUID().slice(0, 8)}@cp.test`, hoursAgo(50)],
        );
      });
    }
    await admin(async (c) => {
      qualifyingId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Qualifying 3d',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: targetFile,
      });
      await c.query(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
           delivery_mode, status, viewed_at
         ) VALUES ($1, $2, 'r1', 1, 'signer', 'Counterparty', 'Test', $3, 'email', 'viewed', $4)`,
        [orgA, qualifyingId, `${randomUUID().slice(0, 8)}@cp.test`, hoursAgo(80)],
      );
    });

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 5 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const sweptIds = sweep.candidates.map((c) => String(c.rawPayload.envelopeId));
    expect(sweptIds).toContain(qualifyingId);
    for (const badId of ineligibleIds) {
      expect(sweptIds).not.toContain(badId);
    }

    // Verify zero CONDITIONS_NOT_MET runs were written for the ineligible 48h rows.
    await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run
          WHERE org_id = $1 AND flow_id = $2`,
        [orgA, thresholdFlow.id],
      );
      expect(rows[0]!.cnt).toBe(0);
    });

    // Advance one previously ineligible envelope from 50h to 80h (zero CONDITIONS_NOT_MET rows were
    // written while it was below threshold above) -> now qualifies and dispatches cleanly.
    const promotedId = ineligibleIds[0]!;
    await admin((c) =>
      c.query(
        `UPDATE ludy_sign.signer SET viewed_at = $3 WHERE org_id = $1 AND envelope_id = $2`,
        [orgA, promotedId, hoursAgo(80)],
      ),
    );
    const sweepAfter = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const promotedCand = sweepAfter.candidates.find((c) => c.rawPayload.envelopeId === promotedId);
    expect(promotedCand).toBeDefined();
    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: thresholdFlow.id,
        triggerEventId: promotedCand!.triggerEventId,
        triggerEventType: 'sign.envelope.attention_needed',
        rawPayload: promotedCand!.rawPayload,
        idempotencyKey: promotedCand!.idempotencyKey,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatched.status).toBe('succeeded');
  });
});
