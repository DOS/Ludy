// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for sign.envelope.expiring_soon (#13986, PR #13977 / #13967):
//   - Excludes hr_contract, meeting_minutes, and retained_org_visible = false across
//     flowScheduleCandidates, loadDryRunSamples (kernel.flow.dry_run), and
//     hydrateTriggerSnapshot (kernel.flow.dispatch).
//   - Verifies envelope_retained_scope_check backs up the defense-in-depth SQL filter on sent rows.
//   - Verifies entity-scoped flows, entity-scoped dry runs, and branch-scoped acting users fail
//     closed with zero leaked envelope IDs, zero tasks, and zero flow_notice notifications
//     (while any kernel.flow_paused alert omits envelope data).
//   - Verifies cross-org isolation and disabled sign app fail-closed behavior.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import type { FlowDryRunResult, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

suite('sign.envelope.expiring_soon confidentiality and branch-scope invariants (#13986)', () => {
  const dbName = `ludy_inv_sign_exp_13986_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let ids: DbIdentifiers;
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let ownerB = '';
  let branchMemberA = '';
  let orgA = '';
  let orgB = '';
  let defaultEntityA = '';
  let branchEntityA = '';

  let fileA!: SeededFile;
  let fileHrA!: SeededFile;
  let fileMinA!: SeededFile;
  let fileB!: SeededFile;

  let envNormalId = '';
  let envInProgId = '';
  let envHrId = '';
  let envMinutesSentId = '';
  let envMinutesPrivateCompletedId = '';
  let envPastId = '';
  let envFarId = '';
  let envOrgBId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function seedPdfFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_kernel.file (
         org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
       ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
       RETURNING id`,
      [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
    );
    return { id: res.rows[0]!.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'in_progress' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    sourceId?: string | null;
    file: SeededFile;
    expiresAtIso: string;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const isCompletedMinutes = isMinutes && isCompleted;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at,
         expires_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, pg_catalog.now(), $14,
         $15::timestamptz, $16
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        opts.sourceId ?? (isMinutes ? randomUUID() : null),
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
        isCompletedMinutes ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isCompletedMinutes ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        isCompleted ? new Date() : null,
        opts.expiresAtIso,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedReadableMeetingWithPublishedMinutes(
    targetOrgId: string,
    recorderUserId: string,
    title: string,
  ): Promise<string> {
    const meetingRes = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_meetings.meeting (
         org_id, recorder_user_id, visibility, title, status,
         consent_method, consent_confirmed_by, audio_retention_date, text_retention_date
       ) VALUES (
         $1, $2, 'org', $3, 'completed',
         'in_writing', $2,
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30,
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30
       )
       RETURNING id`,
      [targetOrgId, recorderUserId, title],
    );
    const meetingId = meetingRes.rows[0]!.id;
    await adminPool!.query(
      `INSERT INTO ludy_meetings.meeting_result (
         org_id, meeting_id, summary, decisions, feature, stage, tainted
       ) VALUES (
         $1, $2, 'Published minutes summary for invariant test', '[]'::jsonb, 'manual', 'published', false
       )`,
      [targetOrgId, meetingId],
    );
    return meetingId;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 });

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-exp-13986',
      subject: randomUUID(),
      email: 'owner-a@inv-13986.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-exp-13986',
      subject: randomUUID(),
      email: 'owner-b@inv-13986.test',
      name: 'Owner B',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-exp-13986',
      subject: randomUUID(),
      email: 'branch-member-a@inv-13986.test',
      name: 'Branch Member A',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Inv Sign Exp Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Inv Sign Exp Org B'));

    defaultEntityA = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgA],
      )
    ).rows[0]!.id;

    branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HCM Branch', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member')`,
      [orgA, branchMemberA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, branchMemberA, branchEntityA, ownerA],
    );

    await adminPool.query(
      `UPDATE ludy_kernel.tenant
       SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'meetings']::text[]))
       WHERE org_id = ANY($1::uuid[])`,
      [[orgA, orgB]],
    );

    fileA = await seedPdfFile(orgA, ownerA, 'normal-a');
    fileHrA = await seedPdfFile(orgA, ownerA, 'hr-secret-a');
    fileMinA = await seedPdfFile(orgA, ownerA, 'minutes-secret-a');
    fileB = await seedPdfFile(orgB, ownerB, 'normal-b');

    const meetingAId = await seedReadableMeetingWithPublishedMinutes(
      orgA,
      ownerA,
      'Readable meeting for expiring_soon invariant',
    );

    const in20h = new Date(Date.now() + 20 * 3_600_000).toISOString();
    const in2d = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const in10d = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const past1h = new Date(Date.now() - 3_600_000).toISOString();

    envNormalId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Eligible quote envelope',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      expiresAtIso: in2d,
    });
    envInProgId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Eligible in-progress envelope',
      status: 'in_progress',
      sourceKind: 'standalone',
      file: fileA,
      expiresAtIso: in20h,
    });
    envHrId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
      expiresAtIso: in2d,
    });
    envMinutesSentId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MINUTES-SENT',
      status: 'sent',
      sourceKind: 'meeting_minutes',
      sourceId: meetingAId,
      file: fileMinA,
      expiresAtIso: in2d,
    });
    // envelope_retained_scope_check permits retained_org_visible IS NOT NULL only on completed
    // meeting_minutes; this row exercises isPrivateRetained in hydrateTriggerSnapshot even when
    // ownerA is created_by and listed in retained_reader_ids (active rows are backed by the CHECK).
    envMinutesPrivateCompletedId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MINUTES-PRIVATE-RETAINED',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceId: meetingAId,
      file: fileMinA,
      expiresAtIso: in2d,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    envPastId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Expired envelope',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      expiresAtIso: past1h,
    });
    envFarId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Far expiry envelope',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      expiresAtIso: in10d,
    });
    envOrgBId = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORG-B-ENVELOPE',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileB,
      expiresAtIso: in2d,
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.all([
      appPool?.end().catch(() => undefined),
      workerPool?.end().catch(() => undefined),
      adminPool?.end().catch(() => undefined),
    ]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('excludes hr_contract, meeting_minutes, and retained_org_visible = false across schedule sweep, dry run, and trigger hydration', async () => {
    // Database CHECK constraint backs up the defense-in-depth SQL filter on active envelopes.
    const in2d = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await expect(
      seedEnvelope({
        orgId: orgA,
        userId: ownerA,
        title: 'Invalid sent private retained envelope',
        status: 'sent',
        sourceKind: 'standalone',
        file: fileA,
        expiresAtIso: in2d,
        retainedOrgVisible: false,
        retainedReaderIds: [ownerA],
      }),
    ).rejects.toMatchObject({ code: '23514' });

    const expFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'sign_envelope_expiring_soon_review', enable: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(expFlow.status).toBe('enabled');
    expect(expFlow.triggerEvent).toBe('sign.envelope.expiring_soon');
    expect(expFlow.legalEntityId).toBeNull();
    expect(expFlow.maxRisk).toBe('R1');

    // 1. flowScheduleCandidates excludes confidential, private retained, expired, out-of-window, and cross-org rows.
    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: expFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const sweepIds = sweep.candidates.map((c) => c.rawPayload.envelopeId);
    expect(sweepIds).toContain(envNormalId);
    expect(sweepIds).toContain(envInProgId);
    expect(sweepIds).not.toContain(envHrId);
    expect(sweepIds).not.toContain(envMinutesSentId);
    expect(sweepIds).not.toContain(envMinutesPrivateCompletedId);
    expect(sweepIds).not.toContain(envPastId);
    expect(sweepIds).not.toContain(envFarId);
    expect(sweepIds).not.toContain(envOrgBId);
    expect(JSON.stringify(sweep.candidates)).not.toContain('SECRET-');

    // Precondition: ownerA can genuinely read the active meeting_minutes envelope under RLS,
    // so dry_run excluding it proves loadDryRunSamples applies the SQL confidentiality filter.
    const readableMinutesEnv = await app.query<{ envelope: { id: string } }>(
      'sign.envelope.get',
      { envelopeId: envMinutesSentId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(readableMinutesEnv.envelope.id).toBe(envMinutesSentId);

    const d3Cand = sweep.candidates.find((c) => c.rawPayload.envelopeId === envNormalId)!;

    // 2. loadDryRunSamples (via kernel.flow.dry_run) matches the exact same safe subset.
    const dryRunByFlow = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: expFlow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dryRunFlowIds = dryRunByFlow.samples.map((s) => s.summary.envelopeId);
    expect(dryRunByFlow.checked).toBe(2);
    expect(dryRunByFlow.matched).toBe(2);
    expect(dryRunFlowIds).toContain(envNormalId);
    expect(dryRunFlowIds).toContain(envInProgId);
    expect(dryRunFlowIds).not.toContain(envHrId);
    expect(dryRunFlowIds).not.toContain(envMinutesSentId);
    expect(dryRunFlowIds).not.toContain(envMinutesPrivateCompletedId);
    expect(dryRunFlowIds).not.toContain(envPastId);
    expect(dryRunFlowIds).not.toContain(envFarId);
    expect(dryRunFlowIds).not.toContain(envOrgBId);
    expect(JSON.stringify(dryRunByFlow.samples)).not.toContain('SECRET-');

    const dryRunByEvent = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'sign.envelope.expiring_soon', limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(dryRunByEvent.samples.map((s) => s.summary.envelopeId).sort()).toEqual(
      [envNormalId, envInProgId].sort(),
    );

    // 3. hydrateTriggerSnapshot (via kernel.flow.dispatch) succeeds for eligible rows and blocks
    // confidential, private retained (even when ownerA is creator and in retained_reader_ids), and cross-org rows.
    const okDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: expFlow.id,
        triggerEventId: d3Cand.triggerEventId,
        triggerEventType: 'sign.envelope.expiring_soon',
        rawPayload: d3Cand.rawPayload,
        idempotencyKey: d3Cand.idempotencyKey,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(okDispatch.status).toBe('succeeded');
    expect(okDispatch.proposalsEnqueued).toHaveLength(0);

    // Deduplication check on second sweep.
    const sweepAfter = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: expFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepAfter.candidates.map((c) => c.rawPayload.envelopeId)).not.toContain(envNormalId);

    for (const [label, badEnvId] of [
      ['hr_contract', envHrId],
      ['meeting_minutes_sent', envMinutesSentId],
      ['meeting_minutes_retained_private', envMinutesPrivateCompletedId],
      ['cross_org', envOrgBId],
    ] as const) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: expFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.expiring_soon',
          rawPayload: { envelopeId: badEnvId, daysUntilExpiry: 2 },
          idempotencyKey: `inv-13986-blocked:${label}:${randomUUID()}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status, label).toBe('blocked');
      expect(blocked.reasonCode, label).toBe('RECORD_UNREADABLE');
      expect(blocked.proposalsEnqueued, label).toHaveLength(0);
    }

    const tasks = await adminPool!.query<{ title: string; description: string }>(
      `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1`,
      [orgA],
    );
    expect(tasks.rows).toHaveLength(1);
    expect(tasks.rows[0]!.description).toContain(envNormalId);
    for (const forbiddenId of [envHrId, envMinutesSentId, envMinutesPrivateCompletedId, envOrgBId]) {
      expect(tasks.rows[0]!.description).not.toContain(forbiddenId);
    }
    expect(tasks.rows[0]!.description).not.toContain('SECRET-');
  });

  it('fails closed for entity-scoped flows, entity-scoped dry runs, branch-scoped actors, and disabled sign app', async () => {
    // Entity-scoped dry run by whole-org owner returns zero rows for both branch and default entities.
    for (const entityId of [branchEntityA, defaultEntityA]) {
      const scopedDryRun = await app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        {
          triggerType: 'schedule',
          triggerEvent: 'sign.envelope.expiring_soon',
          legalEntityId: entityId,
          limit: 20,
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      expect(scopedDryRun.checked).toBe(0);
      expect(scopedDryRun.matched).toBe(0);
      expect(scopedDryRun.samples).toEqual([]);
    }

    // Branch-scoped member cannot run dry_run at all (ADMIN_ROLES guard).
    await expect(
      app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        { triggerType: 'schedule', triggerEvent: 'sign.envelope.expiring_soon', limit: 20 },
        { actor: asUser(branchMemberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const notifCountBefore = Number(
      (
        await adminPool!.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM ludy_kernel.notification
           WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
          [orgA],
        )
      ).rows[0]!.cnt,
    );

    // Entity-scoped flow (created and enabled by whole-org owner) fails closed in sweep, dry run, and dispatch.
    const entityFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Entity scoped expiring invariant flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.expiring_soon',
        legalEntityId: branchEntityA,
        steps: [
          {
            id: 'create_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Should never be created {{trigger.envelope.id}}',
              description: 'Leaked {{trigger.envelope.id}}',
            },
          },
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
      { flowId: entityFlow.id },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const entitySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: entityFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(entitySweep.candidates).toEqual([]);

    const entityFlowDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: entityFlow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(entityFlowDryRun.checked).toBe(0);
    expect(entityFlowDryRun.samples).toEqual([]);

    const entityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: entityFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.expiring_soon',
        rawPayload: { envelopeId: envNormalId, daysUntilExpiry: 2 },
        idempotencyKey: `inv-13986-entity:${randomUUID()}`,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(entityDispatch.status).toBe('blocked');
    expect(entityDispatch.reasonCode).toBe('RECORD_UNREADABLE');
    expect(entityDispatch.proposalsEnqueued).toHaveLength(0);

    // Whole-org flow whose acting user is branch-scoped fails closed in sweep and dispatch.
    const branchActorFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Branch actor expiring invariant flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.expiring_soon',
        steps: [
          {
            id: 'create_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Should never be created {{trigger.envelope.id}}',
              description: 'Leaked {{trigger.envelope.id}}',
            },
          },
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
      { flowId: branchActorFlow.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_kernel.automation_flow
       SET enabled_by = $3, created_by = $3
       WHERE org_id = $1 AND id = $2`,
      [orgA, branchActorFlow.id, branchMemberA],
    );

    const branchSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: branchActorFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(branchSweep.candidates).toEqual([]);

    // flowScheduleCandidates fails closed on !actorCtx.wholeOrg; flowDispatch fails closed at
    // checkLiveActor (ACTOR_REVOKED, because checkLiveActor requires an owner/admin role and
    // branchMemberA is a member) and emits a required kernel.flow_paused alert.
    const branchDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: branchActorFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.expiring_soon',
        rawPayload: { envelopeId: envNormalId, daysUntilExpiry: 2 },
        idempotencyKey: `inv-13986-branch-actor:${randomUUID()}`,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(branchDispatch.status).toBe('blocked');
    expect(branchDispatch.reasonCode).toBe('ACTOR_REVOKED');
    expect(branchDispatch.proposalsEnqueued).toHaveLength(0);

    // Ensure neither scoped flow created any task or kernel.flow_notice notification.
    const leakedTasks = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_kernel.task
       WHERE org_id = $1 AND title LIKE 'Should never be created%'`,
      [orgA],
    );
    expect(Number(leakedTasks.rows[0]!.cnt)).toBe(0);

    const noticeRows = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
      [orgA],
    );
    expect(Number(noticeRows.rows[0]!.cnt)).toBe(notifCountBefore);

    // Verify the expected kernel.flow_paused alert carries no envelope identifiers or secrets.
    const pausedAlerts = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = 'kernel.flow_paused' AND subject_id = $2`,
      [orgA, branchActorFlow.id],
    );
    expect(pausedAlerts.rows).toHaveLength(1);
    expect(pausedAlerts.rows[0]!.detail.reason).toBe('actor_permission_lost');
    const pausedSerialized = JSON.stringify(pausedAlerts.rows[0]!.detail);
    expect(pausedSerialized).not.toContain(envNormalId);
    expect(pausedSerialized).not.toContain('SECRET-');

    // Disabled sign app in orgB returns zero candidates and zero dry-run samples.
    const orgBFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'sign_envelope_expiring_soon_review', enable: true },
      { actor: asUser(ownerB), orgId: orgB },
    );

    // Positive control: orgB sees envOrgBId while sign is enabled.
    const orgBSweepBefore = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: orgBFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgB },
    );
    expect(orgBSweepBefore.candidates.map((c) => c.rawPayload.envelopeId)).toContain(envOrgBId);
    const orgBDryRunBefore = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: orgBFlow.id, limit: 20 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBDryRunBefore.samples.map((s) => s.summary.envelopeId)).toContain(envOrgBId);

    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
      [orgB],
    );

    const orgBSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: orgBFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgB },
    );
    expect(orgBSweep.candidates).toEqual([]);

    const orgBDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: orgBFlow.id, limit: 20 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBDryRun.checked).toBe(0);
    expect(orgBDryRun.samples).toEqual([]);
  });
});
