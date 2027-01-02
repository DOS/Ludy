// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 50-3 (#14386):
//   - Scheduled trigger sign.scheduled_send.missed and starter template scheduled_send_missed_review
//   - Read-only sign.flow.scheduled_send_missed_eval query (zero nested R0 audit_event writes, #14104)
//   - Strictly excludes hr_contract, meeting_minutes, and retained_org_visible = false rows
//     in SQL and JS even for owners/admins
//   - Counts overdue stuck scheduled_send_at drafts (> 24h) and recent (30d) scheduled_send_failed
//     events on still-draft unscheduled envelopes (unless superseded by send_scheduled/send_schedule_cancelled)
//   - Ignores future scheduled drafts, due-now (< 24h) drafts, > 30d failures, and non-draft envelopes
//   - Zero PII egress: canary titles, signer emails, envelope UUIDs, and raw error free text never
//     appear in eval, sweep, preflight, task, or flow run traces
//   - Disables configSourceText and preserves fallbackTainted parity (false when no custom fallback)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-send
//   - Enforces dedup, escalation (failed_recent -> h24_72 -> h72_168 -> d7_plus), stale preferredBucket
//     rejection, pg_catalog.now() clock parity, whole-org owner/admin guard, org_app_on('sign')
//     MODULE_DISABLED, cross-org isolation, and EXPORT_TABLES omission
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
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import { FLOW_SCHEDULE_TRIGGER_EVENTS, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactScheduledSendMissedRunKey,
  isScheduledSendConfidentialEnvelopeRow,
  signCommands,
  signQueries,
  type FlowScheduledSendMissedCandidate,
} from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

suite('Ludy Flows Wave 50-3 sign.scheduled_send.missed (#14386)', () => {
  const dbName = `ludy_test_flows_w50_schedsend_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgOff = '';
  let ownerA = '';
  let ownerB = '';
  let ownerOff = '';
  let memberA = '';
  let entityA = '';
  let fileA: SeededFile;
  let fileB: SeededFile;
  let fileOff: SeededFile;
  let todayIso = '';
  let periodYm = '';

  const CANARY = {
    hrTitle: 'HR-CONFIDENTIAL-SALARY-CANARY-7711',
    minutesTitle: 'BOARD-MINUTES-CONFIDENTIAL-CANARY-7722',
    retainedPrivateTitle: 'RETAINED-PRIVATE-MINUTES-CANARY-7733',
    normalTitle: 'COMMERCIAL-NDA-CANARY-7744',
    signerEmail: 'secret-signer-canary-7755@example.invalid',
    rawErrorCode: 'RAW-ERROR-CANARY-7766',
  };

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };
  const asSignWorker = { type: 'system' as const, component: 'sign.worker' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function dbNow(): Promise<Date> {
    return admin(async (c) => {
      const res = await c.query<{ now: string }>('SELECT pg_catalog.now()::text AS now');
      return new Date(res.rows[0]!.now);
    });
  }

  async function seedFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    return admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (
           org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
         ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
         RETURNING id`,
        [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
      );
      return { id: res.rows[0]!.id, storageKey, generation, sha256 };
    });
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'draft' | 'sent' | 'completed';
    sourceKind: 'standalone' | 'crm_quote' | 'crm_order' | 'project_acceptance' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
    scheduledSendAt?: Date | null;
    scheduledBy?: string | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const hasSchedule = opts.scheduledSendAt !== undefined && opts.scheduledSendAt !== null;
    return admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
           sealed_file_id, sealed_sha256, retained_org_visible, retained_reader_ids,
           sent_at, completed_at, scheduled_send_at, scheduled_by, scheduled_content_hash, created_by
         ) VALUES (
           $1, $2, $3, 'sequential', $4, $5, $6,
           $7, $8, $9, 'passed', $10,
           $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20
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
          isCompleted ? 'sealed' : null,
          isCompleted ? opts.file.id : null,
          isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
          isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
          isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
          opts.status === 'sent' ? new Date() : null,
          isCompleted ? new Date() : null,
          hasSchedule ? opts.scheduledSendAt : null,
          hasSchedule ? (opts.scheduledBy ?? opts.userId) : null,
          hasSchedule ? 'a'.repeat(64) : null,
          opts.userId,
        ],
      );
      return res.rows[0]!.id;
    });
  }

  async function seedSigner(orgId: string, envelopeId: string, email: string): Promise<void> {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, envelope_id, name, email, role_label, routing_order, signer_role, status)
         VALUES ($1, $2, 'Signer Canary', $3, 'Counterparty', 1, 'signer', 'pending')`,
        [orgId, envelopeId, email],
      );
    });
  }

  async function seedSigningEvent(opts: {
    orgId: string;
    envelopeId: string;
    seq: number;
    eventType: 'scheduled_send_failed' | 'send_scheduled' | 'send_schedule_cancelled';
    fileSha256: string;
    payloadJson: Record<string, unknown>;
    occurredAt: Date;
    prevHash?: string;
    eventHash?: string;
  }): Promise<void> {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.signing_event (
           org_id, envelope_id, seq, event_type, actor_type, actor_id, actor_label,
           document_sha256, payload_json, prev_event_hash, event_hash, occurred_at
         ) VALUES ($1, $2, $3, $4, 'system', NULL, 'sign.worker', $5, $6::jsonb, $7, $8, $9::timestamptz)`,
        [
          opts.orgId,
          opts.envelopeId,
          opts.seq,
          opts.eventType,
          opts.fileSha256,
          JSON.stringify(opts.payloadJson),
          opts.prevHash ?? null,
          opts.eventHash ?? randomUUID().replaceAll('-', '').padEnd(64, 'b').slice(0, 64),
          opts.occurredAt.toISOString(),
        ],
      );
    });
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
      issuer: 'flows-w50-schedsend-test',
      subject: randomUUID(),
      email: 'schedsend-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-schedsend-test',
      subject: randomUUID(),
      email: 'schedsend-owner-b@example.com',
      name: 'Owner B',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-schedsend-test',
      subject: randomUUID(),
      email: 'schedsend-owner-off@example.com',
      name: 'Owner Off',
    });
    memberA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-schedsend-test',
      subject: randomUUID(),
      email: 'schedsend-member-a@example.com',
      name: 'Member A',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'SchedSend Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'SchedSend Org B')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'SchedSend Org Sign Off')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgA, memberA],
      );
      entityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = array_append(array_remove(apps_off, 'sign'), 'sign')
         WHERE org_id = $1`,
        [orgOff],
      );
      todayIso = (
        await c.query<{ d: string }>(`SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d`)
      ).rows[0]!.d;
      periodYm = todayIso.slice(0, 7);
    });

    fileA = await seedFile(orgA, ownerA, 'doc-a');
    fileB = await seedFile(orgB, ownerB, 'doc-b');
    fileOff = await seedFile(orgOff, ownerOff, 'doc-off');
  });

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces confidentiality, zero PII, AI-off fallback, zero auto-send, escalation, clock parity, MODULE_DISABLED, whole-org guard, cross-org isolation, and EXPORT_TABLES omission', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.scheduled_send.missed');
    expect(EXPORT_TABLES['kernel.automation_flow_run'].from).toContain('sign.scheduled_send.missed');
    expect(EXPORT_TABLES['kernel.automation_flow_step_run'].from).toContain('sign.scheduled_send.missed');

    // JS defense-in-depth explicitly excludes hr_contract, meeting_minutes, and retained_org_visible = false.
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'hr_contract', retained_org_visible: null })).toBe(true);
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'meeting_minutes', retained_org_visible: null })).toBe(true);
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'standalone', retained_org_visible: false })).toBe(true);
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'unknown_kind', retained_org_visible: null })).toBe(true);
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'standalone', retained_org_visible: null })).toBe(false);
    expect(isScheduledSendConfidentialEnvelopeRow({ source_kind: 'crm_quote', retained_org_visible: true })).toBe(false);

    // Non-system access forbidden.
    await expect(
      worker.query('sign.flow.scheduled_send_missed_eval', {}, { orgId: orgA, actor: asUser(ownerA) }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const now = await dbNow();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const hoursAhead = (h: number) => new Date(now.getTime() + h * 3_600_000);

    // Empty org stays silent.
    expect(
      await worker.query('sign.flow.scheduled_send_missed_eval', {}, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Seed confidential envelopes in orgA: MUST remain invisible even for owners/admins.
    const hrStuckId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: CANARY.hrTitle,
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileA,
      scheduledSendAt: hoursAgo(200),
      scheduledBy: ownerA,
    });
    const hrFailedId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: `${CANARY.hrTitle}-FAILED`,
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileA,
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: hrFailedId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(200).toISOString() },
      occurredAt: hoursAgo(10),
    });

    const minStuckId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: CANARY.minutesTitle,
      status: 'draft',
      sourceKind: 'meeting_minutes',
      file: fileA,
      scheduledSendAt: hoursAgo(200),
      scheduledBy: ownerA,
    });
    const minFailedId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: `${CANARY.minutesTitle}-FAILED`,
      status: 'draft',
      sourceKind: 'meeting_minutes',
      file: fileA,
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: minFailedId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(200).toISOString() },
      occurredAt: hoursAgo(10),
    });

    const retainedPrivateId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: CANARY.retainedPrivateTitle,
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: retainedPrivateId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(200).toISOString() },
      occurredAt: hoursAgo(5),
    });

    // Also seed orgB missed draft (cross-org isolation) and non-triggerable drafts on orgA.
    await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORGB-STUCK-DRAFT',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileB,
      scheduledSendAt: hoursAgo(200),
      scheduledBy: ownerB,
    });
    await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'FUTURE-DRAFT',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAhead(24),
      scheduledBy: ownerA,
    });
    await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'DUE-NOW-NOT-MISSED',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(6),
      scheduledBy: ownerA,
    });
    const oldFailId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'OLD-FAILURE-OVER-30D',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: oldFailId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(24 * 35).toISOString() },
      occurredAt: hoursAgo(24 * 34),
    });
    const cancelledAfterFailId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CANCELLED-AFTER-FAIL',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: cancelledAfterFailId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(50).toISOString() },
      occurredAt: hoursAgo(20),
    });
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: cancelledAfterFailId,
      seq: 2,
      eventType: 'send_schedule_cancelled',
      fileSha256: fileA.sha256,
      payloadJson: {},
      occurredAt: hoursAgo(5),
    });

    // Only confidential/out-of-window/cross-org rows exist -> MUST stay silent.
    expect(
      await worker.query('sign.flow.scheduled_send_missed_eval', {}, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Org with sign disabled -> MODULE_OFF.
    await seedEnvelope({
      orgId: orgOff,
      userId: ownerOff,
      title: 'OFF-ORG-STUCK',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileOff,
      scheduledSendAt: hoursAgo(40),
      scheduledBy: ownerOff,
    });
    await expect(
      worker.query('sign.flow.scheduled_send_missed_eval', {}, { orgId: orgOff, actor: asSystem }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });

    // Install zero-setup scheduled_send_missed_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'scheduled_send_missed_review', enable: false },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // 1. Seed a recent non-confidential failure (< 24h, raw error code canary) -> failed_recent bucket.
    const recentFailAt = hoursAgo(4);
    const recentFailEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: CANARY.normalTitle,
      status: 'draft',
      sourceKind: 'crm_quote',
      file: fileA,
      scheduledSendAt: recentFailAt,
      scheduledBy: ownerA,
    });
    await seedSigner(orgA, recentFailEnvId, CANARY.signerEmail);
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: recentFailEnvId,
        scheduledSendAt: recentFailAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      },
      { actor: asSignWorker, orgId: orgA },
    );
    // Append a seq+1 scheduled_send_failed event with a raw errorCode canary
    // (ludy_sign.signing_event is append-only; never UPDATE it). DISTINCT ON (envelope_id)
    // ORDER BY seq DESC must pick up this latest event without double-counting the envelope.
    const latestEvt = await admin(async (c) =>
      (
        await c.query<{ seq: number; event_hash: string }>(
          `SELECT seq, event_hash FROM ludy_sign.signing_event
           WHERE org_id = $1 AND envelope_id = $2
           ORDER BY seq DESC LIMIT 1`,
          [orgA, recentFailEnvId],
        )
      ).rows[0]!,
    );
    await seedSigningEvent({
      orgId: orgA,
      envelopeId: recentFailEnvId,
      seq: latestEvt.seq + 1,
      eventType: 'scheduled_send_failed',
      fileSha256: fileA.sha256,
      payloadJson: { errorCode: CANARY.rawErrorCode, scheduledFor: recentFailAt.toISOString() },
      occurredAt: new Date(now.getTime() - 3 * 3_600_000),
      prevHash: latestEvt.event_hash,
    });

    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'sign.flow.scheduled_send%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRecent = await worker.query<FlowScheduledSendMissedCandidate | null>(
      'sign.flow.scheduled_send_missed_eval',
      {},
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'sign.flow.scheduled_send%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditAfter).toBe(auditBefore);
    expect(evalRecent).not.toBeNull();
    expect(evalRecent!.bucket).toBe('failed_recent');
    expect(evalRecent!.totalAffectedCount).toBe(1);
    expect(evalRecent!.missedCount).toBe(0);
    expect(evalRecent!.stuckOverdueCount).toBe(0);
    expect(evalRecent!.missedFailedCount).toBe(0);
    expect(evalRecent!.failedOtherCount).toBe(1);
    expect(evalRecent!.lt24hCount).toBe(1);
    expect(evalRecent!.runKey).toBe(compactScheduledSendMissedRunKey(orgA, 'failed_recent', periodYm));
    expect(evalRecent!.runKey.length).toBeLessThanOrEqual(54);

    // Zero PII/canaries in eval JSON.
    const evalJson = JSON.stringify(evalRecent);
    for (const forbidden of [
      CANARY.hrTitle,
      CANARY.minutesTitle,
      CANARY.retainedPrivateTitle,
      CANARY.normalTitle,
      CANARY.signerEmail,
      CANARY.rawErrorCode,
      hrStuckId,
      hrFailedId,
      minStuckId,
      minFailedId,
      retainedPrivateId,
      recentFailEnvId,
    ]) {
      expect(evalJson).not.toContain(forbidden);
    }

    // Sweep emits failed_recent candidate.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toBe(`sched:${flow.id}:schedsend:${evalRecent!.runKey}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);

    // Preflight enforces strict allowlist, disables configSourceText, fallbackTainted false.
    const originalSteps = flow.steps;
    const spoofedSteps = originalSteps.map((s, idx) =>
      idx === 0 ? { ...s, config: { ...s.config, sourceText: 'SPOOFED_CONFIG_SOURCE_TEXT' } } : s,
    );
    await app.execute(
      'kernel.flow.update',
      { flowId: flow.id, steps: spoofedSteps },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: `sched:${flow.id}:schedsend:preflight-check`,
        rawPayload: {
          ...cand.rawPayload,
          title: 'SPOOFED_TITLE',
          signerEmail: 'spoofed@example.com',
          envelopeId: randomUUID(),
          totalAffectedCount: 999,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          errorCode: 'SPOOFED_ERROR',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    expect(preflight.request.facts['scheduledSend.bucket']).toBe('failed_recent');
    expect(preflight.request.facts['scheduledSend.totalAffectedCount']).toBe(1);
    expect(Object.keys(preflight.request.facts)).not.toContain('scheduledSend.runKey');

    const preflightJson = JSON.stringify(preflight.request);
    for (const forbidden of [
      'SPOOFED_CONFIG_SOURCE_TEXT',
      'SPOOFED_TITLE',
      'spoofed@example.com',
      'SPOOFED_ERROR',
      '999',
      evalRecent!.runKey,
      CANARY.hrTitle,
      CANARY.minutesTitle,
      CANARY.retainedPrivateTitle,
      CANARY.normalTitle,
      CANARY.signerEmail,
      CANARY.rawErrorCode,
      recentFailEnvId,
    ]) {
      expect(preflightJson).not.toContain(forbidden);
    }

    // Restore clean template steps before testing AI-off fallback.
    await app.execute(
      'kernel.flow.update',
      { flowId: flow.id, steps: originalSteps },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    // EXPORT_TABLES omits runs and step runs.
    const exportedRuns = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_run'].from} er
             WHERE er.org_id = $1 AND er.trigger_event_type = 'sign.scheduled_send.missed'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const exportedStepRuns = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_step_run'].from} es
             WHERE es.org_id = $1 AND es.run_id = $2`,
            [orgA, completed.runId!],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(exportedRuns).toBe(0);
    expect(exportedStepRuns).toBe(0);

    // Review task created with zero PII and zero auto-send message.
    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 3`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('Thất bại gần đây');
    expect(tasks[0]!.description).toContain('không tự động gửi lại');
    expect(tasks[0]!.description).not.toContain(CANARY.normalTitle);
    expect(tasks[0]!.description).not.toContain(CANARY.signerEmail);
    expect(tasks[0]!.description).not.toContain(CANARY.rawErrorCode);
    expect(tasks[0]!.description).not.toContain(recentFailEnvId);

    // Zero auto-send: envelope remains draft with sent_at = null.
    const envRowAfter = await admin(async (c) =>
      (
        await c.query<{ status: string; sent_at: string | null }>(
          'SELECT status, sent_at::text FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
          [orgA, recentFailEnvId],
        )
      ).rows[0]!,
    );
    expect(envRowAfter.status).toBe('draft');
    expect(envRowAfter.sent_at).toBeNull();

    const stepFallbackRow = await admin(async (c) =>
      (
        await c.query<{ execution_mode: string; tainted_output: boolean }>(
          `SELECT execution_mode, tainted_output FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'summarize_scheduled_send_missed'`,
          [orgA, completed.runId!],
        )
      ).rows[0]!,
    );
    expect(stepFallbackRow.execution_mode).toBe('ai_fallback');
    expect(stepFallbackRow.tainted_output).toBe(false);

    // Same bucket (failed_recent) deduped on next sweep.
    const sweepDup = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepDup.candidates).toHaveLength(0);

    // Stale preferredBucket rejected on dispatch.
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: `sched:${flow.id}:schedsend:stale-d7-test`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'd7_plus' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // 2. Escalation: add a stuck overdue draft (30h ago -> h24_72) -> emits immediately.
    const stuck30hId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'STUCK-30H-DRAFT',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(30),
      scheduledBy: ownerA,
    });
    const sweepH24 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepH24.candidates).toHaveLength(1);
    expect(sweepH24.candidates[0]!.idempotencyKey).toContain(`:h24_72:${periodYm}`);

    // Dispatch h24_72 and verify stuck envelope still untouched (draft, sent_at null).
    const h24Dispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweepH24.candidates[0]!.triggerEventId,
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: sweepH24.candidates[0]!.idempotencyKey,
        rawPayload: sweepH24.candidates[0]!.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(h24Dispatch.status).toBe('succeeded');
    const stuckAfter = await admin(async (c) =>
      (
        await c.query<{ status: string; sent_at: string | null }>(
          'SELECT status, sent_at::text FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
          [orgA, stuck30hId],
        )
      ).rows[0]!,
    );
    expect(stuckAfter.status).toBe('draft');
    expect(stuckAfter.sent_at).toBeNull();

    // 3. Escalation: add a 90h SIGN_SCHEDULE_MISSED failure -> h72_168; then 190h stuck -> d7_plus.
    const fail90hAt = hoursAgo(90);
    const fail90hId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'FAIL-90H-DRAFT',
      status: 'draft',
      sourceKind: 'crm_order',
      file: fileA,
      scheduledSendAt: fail90hAt,
      scheduledBy: ownerA,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: fail90hId,
        scheduledSendAt: fail90hAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_MISSED',
      },
      { actor: asSignWorker, orgId: orgA },
    );
    const evalH72 = await worker.query<FlowScheduledSendMissedCandidate | null>(
      'sign.flow.scheduled_send_missed_eval',
      {},
      { orgId: orgA, actor: asSystem },
    );
    expect(evalH72).not.toBeNull();
    expect(evalH72!.bucket).toBe('h72_168');
    expect(evalH72!.totalAffectedCount).toBe(3);
    expect(evalH72!.missedCount).toBe(2);
    expect(evalH72!.stuckOverdueCount).toBe(1);
    expect(evalH72!.missedFailedCount).toBe(1);
    expect(evalH72!.failedOtherCount).toBe(1);

    await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'STUCK-190H-DRAFT',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(190),
      scheduledBy: ownerA,
    });
    const sweepD7 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepD7.candidates).toHaveLength(1);
    expect(sweepD7.candidates[0]!.idempotencyKey).toContain(`:d7_plus:${periodYm}`);

    // Unresolved d7_plus run key must not mask newer un-notified buckets in the same month.
    const evalAfterD7 = await worker.query<FlowScheduledSendMissedCandidate | null>(
      'sign.flow.scheduled_send_missed_eval',
      { excludeRunKeys: [compactScheduledSendMissedRunKey(orgA, 'd7_plus', periodYm)] },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterD7).not.toBeNull();
    expect(evalAfterD7!.bucket).toBe('h72_168');

    // Member-owned flow fails closed on sweep and dispatch.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow SET enabled_by = $1 WHERE org_id = $2 AND id = $3`,
        [memberA, orgA, flow.id],
      );
    });
    const memberSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(memberSweep.candidates).toHaveLength(0);
    const memberDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: `sched:${flow.id}:schedsend:member-blocked`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'd7_plus' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(memberDispatch.status).toBe('blocked');

    // Whole-org guard: entity-scoped flow fails closed.
    await app.execute('kernel.flow.archive', { flowId: flow.id }, { orgId: orgA, actor: asUser(ownerA) });
    const entityFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'scheduled_send_missed_review', enable: false, legalEntityId: entityA },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entityEnabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: entityFlow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entitySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: entityEnabled.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(entitySweep.candidates).toHaveLength(0);
    const entityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: entityEnabled.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: `sched:${entityEnabled.id}:schedsend:entity-blocked`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'd7_plus' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(entityDispatch.status).toBe('blocked');

    // Module off dispatch returns skipped / MODULE_DISABLED.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'sign') WHERE org_id = $1`,
        [orgOff],
      );
    });
    const offInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'scheduled_send_missed_review', enable: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    const offEnabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: offInstalled.id },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(array_remove(apps_off, 'sign'), 'sign') WHERE org_id = $1`,
        [orgOff],
      );
    });
    const offDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: offEnabled.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: `sched:${offEnabled.id}:schedsend:module-off`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'h24_72' },
      },
      { orgId: orgOff, actor: asSystem },
    );
    expect(offDispatch.status).toBe('skipped');
    expect(offDispatch.reasonCode).toBe('MODULE_DISABLED');
  });

  it('evaluates remaining matchingEntries when higher-priority bucket fails flow condition (#14447)', async () => {
    const condOrg = (await createOrg(app, asUser(ownerA), 'SchedSend Cond Org')).orgId;
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign']::text[]))
         WHERE org_id = $1`,
        [condOrg],
      );
    });
    const condFile = await seedFile(condOrg, ownerA, 'doc-cond');
    const now = await dbNow();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

    // Seed both a d7_plus stuck overdue draft and a failed_recent failure.
    await seedEnvelope({
      orgId: condOrg,
      userId: ownerA,
      title: 'COND-D7-PLUS-STUCK',
      status: 'draft',
      sourceKind: 'standalone',
      file: condFile,
      scheduledSendAt: hoursAgo(200),
      scheduledBy: ownerA,
    });
    const recentId = await seedEnvelope({
      orgId: condOrg,
      userId: ownerA,
      title: 'COND-FAILED-RECENT',
      status: 'draft',
      sourceKind: 'crm_quote',
      file: condFile,
    });
    await seedSigningEvent({
      orgId: condOrg,
      envelopeId: recentId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: condFile.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED', scheduledFor: hoursAgo(2).toISOString() },
      occurredAt: hoursAgo(2),
    });

    const evalRes = await worker.query<FlowScheduledSendMissedCandidate | null>(
      'sign.flow.scheduled_send_missed_eval',
      {},
      { orgId: condOrg, actor: asSystem },
    );
    expect(evalRes).not.toBeNull();
    expect(evalRes!.bucket).toBe('d7_plus');
    expect(evalRes!.matchingBuckets).toEqual(['d7_plus', 'failed_recent']);
    expect(evalRes!.matchingEntries.map((e) => e.bucket)).toEqual(['d7_plus', 'failed_recent']);

    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'scheduled_send_missed_review', enable: false },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: condInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'scheduledSend.bucket',
              op: 'eq',
              value: 'failed_recent',
            },
          ],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condInstalled.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(1);
    expect(sweep.candidates[0]!.rawPayload).toEqual({
      period: periodYm,
      bucket: 'failed_recent',
    });
    expect(sweep.candidates[0]!.idempotencyKey).toContain(`:failed_recent:${periodYm}`);

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: sweep.candidates[0]!.triggerEventId,
        triggerEventType: 'sign.scheduled_send.missed',
        idempotencyKey: sweep.candidates[0]!.idempotencyKey,
        rawPayload: sweep.candidates[0]!.rawPayload,
      },
      { orgId: condOrg, actor: asSystem },
    );
    expect(dispatched.status).toBe('succeeded');

    // Subsequent sweep stays quiet: failed_recent is deduped and d7_plus still fails condition.
    const sweepAgain = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(sweepAgain.candidates).toHaveLength(0);
  });

  it('aggregates bucket presence in SQL before any 500-row cap so older d7_plus rows never hide failed_recent (#14447)', async () => {
    const capOrg = (await createOrg(app, asUser(ownerA), 'SchedSend Cap Org')).orgId;
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign']::text[]))
         WHERE org_id = $1`,
        [capOrg],
      );
    });
    const capFile = await seedFile(capOrg, ownerA, 'doc-cap');
    const now = await dbNow();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const oldFailedAt = hoursAgo(240);
    const recentFailedAt = hoursAgo(1);
    const malformedOccurredAt = hoursAgo(2);
    const stuckH24At = hoursAgo(30);

    // Bulk-seed 505 older d7_plus failed drafts and 505 older d7_plus stuck overdue drafts.
    await admin(async (c) => {
      await c.query(
        `WITH inserted AS (
           INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, created_by
           )
           SELECT
             $1::uuid,
             'BULK-OLD-FAIL-' || g::text,
             'draft',
             'sequential',
             'standalone',
             $2::uuid,
             $3,
             $4,
             $5,
             'passed',
             $6::uuid
           FROM pg_catalog.generate_series(1, 505) AS g
           RETURNING id
         )
         INSERT INTO ludy_sign.signing_event (
           org_id, envelope_id, seq, event_type, actor_type, actor_id, actor_label,
           document_sha256, payload_json, prev_event_hash, event_hash, occurred_at
         )
         SELECT
           $1::uuid,
           inserted.id,
           1,
           'scheduled_send_failed',
           'system',
           NULL,
           'sign.worker',
           $5,
           jsonb_build_object('errorCode', 'SIGN_SCHEDULE_MISSED', 'scheduledFor', $7::text),
           NULL,
           pg_catalog.repeat(pg_catalog.md5(inserted.id::text), 2),
           $8::timestamptz
         FROM inserted`,
        [
          capOrg,
          capFile.id,
          capFile.storageKey,
          capFile.generation,
          capFile.sha256,
          ownerA,
          oldFailedAt.toISOString(),
          oldFailedAt.toISOString(),
        ],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status,
           scheduled_send_at, scheduled_by, scheduled_content_hash, created_by
         )
         SELECT
           $1::uuid,
           'BULK-OLD-STUCK-' || g::text,
           'draft',
           'sequential',
           'standalone',
           $2::uuid,
           $3,
           $4,
           $5,
           'passed',
           $7::timestamptz,
           $6::uuid,
           $8,
           $6::uuid
         FROM pg_catalog.generate_series(1, 505) AS g`,
        [
          capOrg,
          capFile.id,
          capFile.storageKey,
          capFile.generation,
          capFile.sha256,
          ownerA,
          oldFailedAt.toISOString(),
          'a'.repeat(64),
        ],
      );
    });

    // Seed 1 brand-new failed_recent draft and 1 h24_72 stuck overdue draft.
    const recentFailId = await seedEnvelope({
      orgId: capOrg,
      userId: ownerA,
      title: 'CAP-NEW-FAILED-RECENT',
      status: 'draft',
      sourceKind: 'crm_order',
      file: capFile,
    });
    await seedSigningEvent({
      orgId: capOrg,
      envelopeId: recentFailId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: capFile.sha256,
      payloadJson: { errorCode: CANARY.rawErrorCode, scheduledFor: recentFailedAt.toISOString() },
      occurredAt: recentFailedAt,
    });
    await seedEnvelope({
      orgId: capOrg,
      userId: ownerA,
      title: 'CAP-STUCK-H24-72',
      status: 'draft',
      sourceKind: 'standalone',
      file: capFile,
      scheduledSendAt: stuckH24At,
      scheduledBy: ownerA,
    });

    // Seed a malformed/special PG literal scheduledFor ('infinity') that must fall back to occurred_at.
    const specialForId = await seedEnvelope({
      orgId: capOrg,
      userId: ownerA,
      title: 'CAP-MALFORMED-SCHEDULED-FOR',
      status: 'draft',
      sourceKind: 'standalone',
      file: capFile,
    });
    await seedSigningEvent({
      orgId: capOrg,
      envelopeId: specialForId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: capFile.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: 'infinity' },
      occurredAt: malformedOccurredAt,
    });

    // Seed confidential h72_168 rows: MUST remain excluded even when total rows > 500.
    const hrMidId = await seedEnvelope({
      orgId: capOrg,
      userId: ownerA,
      title: CANARY.hrTitle,
      status: 'draft',
      sourceKind: 'hr_contract',
      file: capFile,
    });
    await seedSigningEvent({
      orgId: capOrg,
      envelopeId: hrMidId,
      seq: 1,
      eventType: 'scheduled_send_failed',
      fileSha256: capFile.sha256,
      payloadJson: { errorCode: 'SIGN_SCHEDULE_MISSED', scheduledFor: hoursAgo(96).toISOString() },
      occurredAt: hoursAgo(96),
    });

    const evalCap = await worker.query<FlowScheduledSendMissedCandidate | null>(
      'sign.flow.scheduled_send_missed_eval',
      {},
      { orgId: capOrg, actor: asSystem },
    );
    expect(evalCap).not.toBeNull();
    expect(evalCap!.truncated).toBe(false);
    expect(evalCap!.bucket).toBe('d7_plus');
    expect(evalCap!.matchingBuckets).toEqual(['d7_plus', 'h24_72', 'failed_recent']);
    expect(evalCap!.d7PlusCount).toBe(1010);
    expect(evalCap!.h24_72Count).toBe(1);
    expect(evalCap!.d3_7Count).toBe(0);
    expect(evalCap!.lt24hCount).toBe(2);
    expect(evalCap!.stuckOverdueCount).toBe(506);
    expect(evalCap!.missedFailedCount).toBe(506);
    expect(evalCap!.failedOtherCount).toBe(1);
    expect(evalCap!.missedCount).toBe(1012);
    expect(evalCap!.totalAffectedCount).toBe(1013);

    // Zero PII/UUID/error leakage across summary result.
    const evalCapJson = JSON.stringify(evalCap);
    for (const forbidden of [
      CANARY.hrTitle,
      CANARY.rawErrorCode,
      recentFailId,
      specialForId,
      hrMidId,
    ]) {
      expect(evalCapJson).not.toContain(forbidden);
    }

    // Conditioned flow on failed_recent discovers and fires cleanly despite 1010 older d7_plus rows.
    const capInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'scheduled_send_missed_review', enable: false },
      { orgId: capOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: capInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'scheduledSend.bucket',
              op: 'eq',
              value: 'failed_recent',
            },
          ],
        },
      },
      { orgId: capOrg, actor: asUser(ownerA) },
    );
    const capFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: capInstalled.id },
      { orgId: capOrg, actor: asUser(ownerA) },
    );
    const capSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: capFlow.id, limit: 10 },
      { orgId: capOrg, actor: asSystem },
    );
    expect(capSweep.candidates).toHaveLength(1);
    expect(capSweep.candidates[0]!.rawPayload).toEqual({
      period: periodYm,
      bucket: 'failed_recent',
    });
  });
});
