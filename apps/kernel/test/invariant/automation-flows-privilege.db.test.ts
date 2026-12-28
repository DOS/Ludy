// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Ludy Flows live acting-user privilege checks, confidentiality guards,
// channel membership checks, and SystemActor R0/R1 action adapters (#13408, Refs #13365).
// Self-contained: imports only workspace packages and ./fixtures/** helpers.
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
} from '@ludy/kernel';
import type { FlowRunView, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM_FLOW = { type: 'system' as const, component: 'kernel.flows' };
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows live privilege, confidentiality, and R0/R1 adapter invariants (#13408)', () => {
  const dbName = `ludy_test_flows_priv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let adminUser = '';
  let scopedAdmin = '';
  let otherUser = '';
  let orgId = '';
  let entity1 = '';
  let entity2 = '';
  let partyId = '';
  let dealId = '';
  let stageOpenId = '';
  let stageWonId = '';
  let conversationId = '';
  let publicChannelId = '';
  let privateChannelId = '';
  let templateProjectId = '';
  let openProjectId = '';
  let privateProjectId = '';
  let employeeId = '';
  let leaveRequestId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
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
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(user) : user;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    const buildRuntime = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [
          ...kernelCommands,
          ...crmCommands,
          ...financeCommands,
          ...projectsCommands,
          ...hrCommands,
          ...messengerCommands,
          ...meetingsCommands,
          ...signCommands,
        ],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...financeQueries,
          ...projectsQueries,
          ...hrQueries,
          ...messengerQueries,
          ...meetingsQueries,
          ...signQueries,
        ],
      });
    };
    app = buildRuntime(appUrl);
    worker = buildRuntime(workerUrl);

    const db = createDb(pools[0] as pg.Pool);
    const makeUser = (tag: string) =>
      upsertIdentity(db, {
        issuer: 'flows-priv-test',
        subject: randomUUID(),
        email: `${tag}@flows-priv.test`,
        name: tag,
      });

    owner = await makeUser('owner');
    adminUser = await makeUser('admin-user');
    scopedAdmin = await makeUser('scoped-admin');
    otherUser = await makeUser('other-user');

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Priv Org'));

    await admin(async (c) => {
      entity1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;
      entity2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
           VALUES ($1, 'Branch 2', false, $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      for (const [uid, role] of [
        [adminUser, 'admin'],
        [scopedAdmin, 'admin'],
        [otherUser, 'member'],
      ] as const) {
        await c.query(
          'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)',
          [orgId, uid, role],
        );
      }

      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name)
           VALUES ($1, 'organization', 'Priv Customer') RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 1) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      stageOpenId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Qualified', 'open', 1) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stageWonId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 2) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;

      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Adapter Deal', '15000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, stageOpenId, owner],
        )
      ).rows[0]!.id;

      const connId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-priv', 'OA Priv', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      conversationId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation (
             org_id, channel_connection_id, kind, external_thread_id, party_id, last_seq
           ) VALUES ($1, $2, 'direct', 'thread-priv', $3, 1) RETURNING id`,
          [orgId, connId, partyId],
        )
      ).rows[0]!.id;

      publicChannelId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, created_by)
           VALUES ($1, 'public', 'General', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role)
         VALUES ($1, $2, $3, 'owner')`,
        [orgId, publicChannelId, owner],
      );

      privateChannelId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, created_by)
           VALUES ($1, 'private', 'Exec Only', $2) RETURNING id`,
          [orgId, otherUser],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role)
         VALUES ($1, $2, $3, 'owner')`,
        [orgId, privateChannelId, otherUser],
      );

      templateProjectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, template_tasks, visibility, created_by)
           VALUES ($1, 'Delivery Template', true, '[{"title":"Kickoff call"}]'::jsonb, 'org', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      openProjectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, created_by)
           VALUES ($1, 'Open Delivery', false, 'org', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      privateProjectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, owner_user_id, created_by)
           VALUES ($1, 'Secret Project', false, 'private', $2, $2) RETURNING id`,
          [orgId, otherUser],
        )
      ).rows[0]!.id;

      employeeId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_hr.payroll_employee (org_id, legal_entity_id, display_name, user_id, created_by)
           VALUES ($1, $2, 'Staff A', $3, $4) RETURNING id`,
          [orgId, entity1, otherUser, owner],
        )
      ).rows[0]!.id;
      leaveRequestId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_hr.leave_request (
             org_id, legal_entity_id, employee_id, month, start_on, end_on, kind, days, status, created_by
           ) VALUES ($1, $2, $3, '2026-12', '2026-12-29', '2026-12-30', 'annual_leave', '2', 'approved', $4)
           RETURNING id`,
          [orgId, entity1, employeeId, owner],
        )
      ).rows[0]!.id;
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('auto-pauses flow and notifies owners/admins when enabled_by loses admin privilege', async () => {
    const created = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Admin-owned Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 't1',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Should not run after demotion' },
          },
        ],
      },
      { orgId, actor: asUser(adminUser) },
    );
    const flowId = created.id;

    await app.execute<FlowView>('kernel.flow.enable', { flowId }, { orgId, actor: asUser(adminUser) });

    // Demote adminUser to member.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member'
         WHERE org_id = $1 AND user_id = $2`,
        [orgId, adminUser],
      );
    });

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatched.status).toBe('blocked');
    expect(dispatched.reasonCode).toBe('ACTOR_REVOKED');

    await admin(async (c) => {
      const flow = (
        await c.query<{ status: string; paused_reason: string | null }>(
          'SELECT status, paused_reason FROM ludy_kernel.automation_flow WHERE id = $1',
          [flowId],
        )
      ).rows[0]!;
      expect(flow.status).toBe('paused');
      expect(flow.paused_reason).toBe('actor_permission_lost');

      const notices = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.notification
           WHERE org_id = $1 AND kind = 'kernel.flow_paused'`,
          [orgId],
        )
      ).rows[0]!.n;
      expect(notices).toBeGreaterThan(0);
    });

    // Lease-expired crashed run MUST also fail closed with ACTOR_REVOKED when enabled_by was demoted.
    const expiredRunId = randomUUID();
    const expiredEvId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow SET status = 'enabled', paused_reason = NULL WHERE id = $1`,
        [flowId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
           next_step_index, status, lease_expires_at
         ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.won', $5, $4, 0, $6, 0, 'running', now() - interval '5 minutes')`,
        [orgId, expiredRunId, flowId, expiredEvId, `event:${expiredEvId}`, adminUser],
      );
    });
    const resumedAfterRevoke = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: expiredEvId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(resumedAfterRevoke.status).toBe('blocked');
    expect(resumedAfterRevoke.reasonCode).toBe('ACTOR_REVOKED');
    expect(resumedAfterRevoke.stepsExecuted).toBe(0);
  });

  it('refuses cross-entity records and confidential sign/meeting records the acting user cannot read', async () => {
    // 1. Cross-entity payment collection: flow is scoped to entity1, intent belongs to entity2.
    const intentEntity2Id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent (
           org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, paid_amount, currency, status, qr_data
         ) VALUES ($1, $2, $3, 'tingee', 'invoice', 'HD-BRANCH2-01', '1000000', '1000000', 'VND', 'paid', 'QRDATA')`,
        [orgId, intentEntity2Id, entity2],
      );
    });

    const entityFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Scoped Collection Watcher',
        triggerType: 'event',
        triggerEvent: 'finance.payment_collection.received',
        legalEntityId: entity1,
        steps: [
          {
            id: 'n1',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(scopedAdmin) },
    );
    await app.execute('kernel.flow.enable', { flowId: entityFlow.id }, { orgId, actor: asUser(scopedAdmin) });

    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: entityFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.payment_collection.received',
        rawPayload: { intentId: intentEntity2Id },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(crossEntityDispatch.status).toBe('blocked');
    expect(crossEntityDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // 2. Confidential eSign meeting_minutes envelope created by otherUser (owner not in retained_reader_ids).
    const secretEnvelopeId = randomUUID();
    const secretFileId = randomUUID();
    const secretSourceId = randomUUID();
    const secretSha = randomUUID().replaceAll('-', '').repeat(2);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, generation
         ) VALUES ($1, $2, $3, $4, 'board-minutes.pdf', 'application/pdf', '100', 'sign_document', $5)`,
        [orgId, secretFileId, secretSha, `org/${orgId}/${secretSha}`, `content:${secretSha}`],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, source_kind, source_id, source_revision, source_file_id,
           source_storage_key, source_generation, source_sha256, created_by,
           retained_org_visible, retained_reader_ids
         ) VALUES (
           $1, $2, 'Confidential Board Minutes', 'completed', 'meeting_minutes', $3, 'legacy', $4,
           $5, $6, $7, $8, false, ARRAY[]::uuid[]
         )`,
        [
          orgId,
          secretEnvelopeId,
          secretSourceId,
          secretFileId,
          `org/${orgId}/${secretSha}`,
          `content:${secretSha}`,
          secretSha,
          otherUser,
        ],
      );
    });

    const signFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Sign Watcher',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        steps: [
          {
            id: 'n1',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: signFlow.id }, { orgId, actor: asUser(owner) });

    const signBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: signFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: secretEnvelopeId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(signBlocked.status).toBe('blocked');
    expect(signBlocked.reasonCode).toBe('RECORD_UNREADABLE');

    // Grant owner explicit retained_reader_ids access -> succeeds with redacted step summary.
    await admin(async (c) => {
      await c.query(
        'UPDATE ludy_sign.envelope SET retained_reader_ids = ARRAY[$2::uuid] WHERE id = $1',
        [secretEnvelopeId, owner],
      );
    });
    const signAllowed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: signFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: secretEnvelopeId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(signAllowed.status).toBe('succeeded');

    // 2b. hr_contract envelope created by adminUser: matches hr_contract_select RLS (owner/admin/created_by)
    // so owner-enabled flow succeeds while still keeping step summaries confidentially redacted.
    const hrEnvelopeId = randomUUID();
    const hrFileId = randomUUID();
    const hrSourceId = randomUUID();
    const hrSha = randomUUID().replaceAll('-', '').repeat(2);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, generation
         ) VALUES ($1, $2, $3, $4, 'labor-contract.pdf', 'application/pdf', '100', 'sign_document', $5)`,
        [orgId, hrFileId, hrSha, `org/${orgId}/${hrSha}`, `content:${hrSha}`],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, source_kind, source_id, source_revision, source_file_id,
           source_storage_key, source_generation, source_sha256, created_by,
           retained_org_visible, retained_reader_ids
         ) VALUES (
           $1, $2, 'Labor Contract', 'completed', 'hr_contract', $3, 'legacy', $4,
           $5, $6, $7, $8, true, ARRAY[]::uuid[]
         )`,
        [
          orgId,
          hrEnvelopeId,
          hrSourceId,
          hrFileId,
          `org/${orgId}/${hrSha}`,
          `content:${hrSha}`,
          hrSha,
          adminUser,
        ],
      );
    });

    const hrContractAllowed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: signFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: hrEnvelopeId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(hrContractAllowed.status).toBe('succeeded');
    await admin(async (c) => {
      const hrStepRow = (
        await c.query<{ input_summary: Record<string, unknown>; output_summary: Record<string, unknown> }>(
          `SELECT input_summary, output_summary FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2`,
          [orgId, hrContractAllowed.runId],
        )
      ).rows[0]!;
      expect(hrStepRow.input_summary).toEqual({ redacted: true });
      expect(hrStepRow.output_summary).toEqual({ redacted: true });
    });

    // 3. Private meeting recorded by otherUser (owner not in meeting_reader).
    const privateMeetingId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, recorder_user_id, visibility, status,
           consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
           audio_retention_date, text_retention_date
         ) VALUES (
           $1, $2, 'Board Private', 'vi', now(), $3, 'attendees', 'ready',
           'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365
         )`,
        [orgId, privateMeetingId, otherUser],
      );
    });

    const meetingFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Meeting Watcher',
        triggerType: 'event',
        triggerEvent: 'meetings.minutes.published',
        steps: [
          {
            id: 'n1',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: meetingFlow.id }, { orgId, actor: asUser(owner) });

    const meetingBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(meetingBlocked.status).toBe('blocked');
    expect(meetingBlocked.reasonCode).toBe('RECORD_UNREADABLE');

    // Grant owner reader access -> SystemActor meeting snapshot helper now succeeds.
    await admin(async (c) => {
      await c.query(
        'INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)',
        [orgId, randomUUID(), privateMeetingId, owner],
      );
    });
    const meetingAllowed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(meetingAllowed.status).toBe('succeeded');

    // Confidential run summaries must be fully redacted (no command or IDs leaked).
    await admin(async (c) => {
      const stepRow = (
        await c.query<{ input_summary: Record<string, unknown>; output_summary: Record<string, unknown> }>(
          `SELECT input_summary, output_summary FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2`,
          [orgId, meetingAllowed.runId],
        )
      ).rows[0]!;
      expect(stepRow.input_summary).toEqual({ redacted: true });
      expect(stepRow.output_summary).toEqual({ redacted: true });
    });

    // Non-admin member cannot inspect flow run history (blocks status/reasonCode side-channel oracle).
    await expect(
      app.query<FlowRunView[]>(
        'kernel.flow.runs.list',
        { flowId: meetingFlow.id },
        { orgId, actor: asUser(otherUser) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner/admin can still read flow run history.
    const ownerRuns = await app.query<FlowRunView[]>(
      'kernel.flow.runs.list',
      { flowId: meetingFlow.id },
      { orgId, actor: asUser(owner) },
    );
    expect(ownerRuns.length).toBeGreaterThan(0);

    // Non-admin reading flow definitions receives redacted conditions, triggerConfig, and step configs.
    const conditionedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Sensitive Condition Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        triggerConfig: { tag: 'vip' },
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gte', value: '50000000' }],
        },
        steps: [
          {
            id: 'n1',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    const memberView = await app.query<FlowView>(
      'kernel.flow.get',
      { flowId: conditionedFlow.id },
      { orgId, actor: asUser(otherUser) },
    );
    expect(memberView.conditions).toEqual({});
    expect(memberView.triggerConfig).toEqual({});
    expect(memberView.steps[0]?.config).toEqual({});

    const memberList = await app.query<FlowView[]>(
      'kernel.flow.list',
      {},
      { orgId, actor: asUser(otherUser) },
    );
    const listed = memberList.find((f) => f.id === conditionedFlow.id);
    expect(listed?.conditions).toEqual({});
    expect(listed?.triggerConfig).toEqual({});
    expect(listed?.steps[0]?.config).toEqual({});

    const ownerView = await app.query<FlowView>(
      'kernel.flow.get',
      { flowId: conditionedFlow.id },
      { orgId, actor: asUser(owner) },
    );
    expect(ownerView.conditions).toMatchObject({ combinator: 'and' });
  });

  it('executes all R0/R1 SystemActor adapters when authorized and fails closed on private channel or private project', async () => {
    // Unauthorized Messenger channel post triggers pre-flight auto-pause (ACTOR_REVOKED / actor_permission_lost).
    const unauthChannelFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Unauthorized Channel Post',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'post_private',
            kind: 'action',
            actionType: 'messenger.message.system_post',
            config: { channelId: privateChannelId, body: 'Unauthorized injection' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: unauthChannelFlow.id }, { orgId, actor: asUser(owner) });

    const chFail = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: unauthChannelFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(chFail.status).toBe('blocked');
    expect(chFail.reasonCode).toBe('ACTOR_REVOKED');

    await admin(async (c) => {
      const f = (
        await c.query<{ status: string; paused_reason: string | null }>(
          'SELECT status, paused_reason FROM ludy_kernel.automation_flow WHERE id = $1',
          [unauthChannelFlow.id],
        )
      ).rows[0]!;
      expect(f.status).toBe('paused');
      expect(f.paused_reason).toBe('actor_permission_lost');
    });

    // Unauthorized private project task must fail closed (even for an org owner not in project_member).
    const unauthProjectFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Unauthorized Private Project Task',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'priv_task',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId: privateProjectId, title: 'Injected into secret project' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: unauthProjectFlow.id }, { orgId, actor: asUser(owner) });

    const projFail = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: unauthProjectFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(projFail.status).toBe('failed');
    expect(projFail.reasonCode).toBe('FORBIDDEN');

    // Now test ALL authorized R0/R1 adapters end-to-end as SystemActor (without triggering userOf(ctx.actor)).
    const allAdaptersFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'All R0/R1 Adapters E2E',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        steps: [
          {
            id: 's_proj_tpl',
            kind: 'action',
            actionType: 'projects.flow.create_project_from_template',
            config: {
              templateId: templateProjectId,
              name: 'Client Delivery {{trigger.deal.id}}',
            },
          },
          {
            id: 's_proj_task',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: {
              projectId: openProjectId,
              title: 'Kickoff for {{trigger.deal.id}}',
            },
          },
          {
            id: 's_kernel_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'General ops follow-up',
            },
          },
          {
            id: 's_move_deal',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            config: {
              dealId,
              stageId: stageWonId,
            },
          },
          {
            id: 's_assign_conv',
            kind: 'action',
            actionType: 'kernel.flow.assign_conversation',
            config: {
              conversationId,
              assigneeUserId: scopedAdmin,
            },
          },
          {
            id: 's_note_conv',
            kind: 'action',
            actionType: 'kernel.flow.add_conversation_note',
            config: {
              conversationId,
              body: 'Auto-assigned by flow',
            },
          },
          {
            id: 's_msg_post',
            kind: 'action',
            actionType: 'messenger.message.system_post',
            config: {
              channelId: publicChannelId,
              body: 'Deal moved by Ludy Flows',
            },
          },
          {
            id: 's_notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: {
              kind: 'kernel.flow_notice',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: allAdaptersFlow.id }, { orgId, actor: asUser(owner) });

    const allOk = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: allAdaptersFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(allOk.status).toBe('succeeded');
    expect(allOk.stepsExecuted).toBe(8);

    // Also test kernel.calendar.leave_block_add via hr.leave.approved (reads via SECURITY DEFINER HR snapshot helper).
    const leaveFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Leave OOO Block',
        triggerType: 'event',
        triggerEvent: 'hr.leave.approved',
        steps: [
          {
            id: 's_cal',
            kind: 'action',
            actionType: 'kernel.calendar.leave_block_add',
            config: {
              title: 'Nghi phep da duyet',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: leaveFlow.id }, { orgId, actor: asUser(owner) });

    const leaveOk = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leaveFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.leave.approved',
        rawPayload: { leaveRequestId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(leaveOk.status).toBe('succeeded');

    await admin(async (c) => {
      const calEvents = (
        await c.query<{ title: string; user_id: string }>(
          'SELECT title, user_id FROM ludy_kernel.calendar_event WHERE org_id = $1 AND user_id = $2',
          [orgId, otherUser],
        )
      ).rows;
      expect(calEvents).toHaveLength(1);
      expect(calEvents[0]!.title).toBe('Nghi phep da duyet');
    });
  });
});
