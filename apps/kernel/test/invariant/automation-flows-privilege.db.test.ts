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
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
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
          ...projectsCommands,
          ...hrCommands,
          ...messengerCommands,
        ],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...projectsQueries,
          ...hrQueries,
          ...messengerQueries,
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
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default)
           VALUES ($1, 'Branch 2', false) RETURNING id`,
          [orgId],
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
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, $4)`,
        [orgId, scopedAdmin, entity1, owner],
      );

      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, created_by)
           VALUES ($1, 'customer', 'Priv Customer', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 0) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      stageOpenId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Qualified', 'open', 0) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stageWonId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 1) RETURNING id`,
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
          `INSERT INTO ludy_kernel.channel_connection (org_id, kind, external_id, display_name, status, connected_by)
           VALUES ($1, 'zalo_oa', 'oa-priv', 'OA Priv', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      conversationId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation (
             org_id, channel_connection_id, kind, external_thread_id, party_id, last_seq
           ) VALUES ($1, $2, 'zalo_oa', 'thread-priv', $3, 1) RETURNING id`,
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
           ) VALUES ($1, $2, $3, '2026-12', '2026-12-29', '2026-12-30', 'annual', '2', 'approved', $4)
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
    expect(created.status).toBe('ok');
    if (created.status !== 'ok') throw new Error('expected ok');
    const flowId = created.value.id;

    const enabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId },
      { orgId, actor: asUser(adminUser) },
    );
    expect(enabled.status).toBe('ok');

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
    expect(dispatched.status).toBe('ok');
    if (dispatched.status !== 'ok') throw new Error('expected ok');
    expect(dispatched.value.status).toBe('blocked');
    expect(dispatched.value.reasonCode).toBe('ACTOR_REVOKED');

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
  });

  it('refuses cross-entity records and confidential sign/meeting records the acting user cannot read', async () => {
    // 1. Cross-entity voucher: scopedAdmin is restricted to entity1, voucher is in entity2.
    const voucherEntity2Id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.cash_voucher (
           org_id, id, voucher_type, number, voucher_date, cash_account, description, amount, legal_entity_id
         ) VALUES ($1, $2, 'receipt', 9901, '2026-12-28', '1111', 'Branch 2 cash', '1000000', $3)`,
        [orgId, voucherEntity2Id, entity2],
      );
    });

    const entityFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Scoped Voucher Watcher',
        triggerType: 'event',
        triggerEvent: 'finance.voucher.recorded',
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
    expect(entityFlow.status).toBe('ok');
    if (entityFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: entityFlow.value.id }, { orgId, actor: asUser(scopedAdmin) });

    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: entityFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.voucher.recorded',
        rawPayload: { voucherId: voucherEntity2Id },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(crossEntityDispatch.status).toBe('ok');
    if (crossEntityDispatch.status === 'ok') {
      expect(crossEntityDispatch.value.status).toBe('blocked');
      expect(crossEntityDispatch.value.reasonCode).toBe('RECORD_UNREADABLE');
    }

    // 2. Confidential eSign HR contract created by otherUser (owner not in retained_reader_ids).
    const secretEnvelopeId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, source_kind, source_sha256, created_by, retained_org_visible, retained_reader_ids
         ) VALUES ($1, $2, 'Confidential HR Contract', 'hr_contract', repeat('a', 64), $3, false, ARRAY[]::uuid[])`,
        [orgId, secretEnvelopeId, otherUser],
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
    expect(signFlow.status).toBe('ok');
    if (signFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: signFlow.value.id }, { orgId, actor: asUser(owner) });

    const signBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: signFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: secretEnvelopeId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(signBlocked.status).toBe('ok');
    if (signBlocked.status === 'ok') {
      expect(signBlocked.value.status).toBe('blocked');
      expect(signBlocked.value.reasonCode).toBe('RECORD_UNREADABLE');
    }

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
        flowId: signFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: secretEnvelopeId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(signAllowed.status).toBe('ok');
    if (signAllowed.status === 'ok') {
      expect(signAllowed.value.status).toBe('succeeded');
    }

    // 3. Private meeting recorded by otherUser (owner not in meeting_reader).
    const privateMeetingId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, recorder_user_id, visibility, title, consent_method,
           consent_confirmed_by, audio_retention_date
         ) VALUES ($1, $2, $3, 'private', 'Board Private', 'verbal', $3, '2027-01-31')`,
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
    expect(meetingFlow.status).toBe('ok');
    if (meetingFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: meetingFlow.value.id }, { orgId, actor: asUser(owner) });

    const meetingBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(meetingBlocked.status).toBe('ok');
    if (meetingBlocked.status === 'ok') {
      expect(meetingBlocked.value.status).toBe('blocked');
      expect(meetingBlocked.value.reasonCode).toBe('RECORD_UNREADABLE');
    }
  });

  it('executes all R0/R1 SystemActor adapters when authorized and fails closed on private channel or private project', async () => {
    // Unauthorized Messenger channel post + unauthorized private project task must fail closed.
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
    expect(unauthChannelFlow.status).toBe('ok');
    if (unauthChannelFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: unauthChannelFlow.value.id }, { orgId, actor: asUser(owner) });

    const chFail = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: unauthChannelFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(chFail.status).toBe('ok');
    if (chFail.status === 'ok') {
      expect(chFail.value.status).toBe('failed');
      expect(chFail.value.reasonCode).toBe('CHANNEL_ACCESS_DENIED');
    }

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
    expect(unauthProjectFlow.status).toBe('ok');
    if (unauthProjectFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: unauthProjectFlow.value.id }, { orgId, actor: asUser(owner) });

    const projFail = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: unauthProjectFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(projFail.status).toBe('ok');
    if (projFail.status === 'ok') {
      expect(projFail.value.status).toBe('failed');
      expect(projFail.value.reasonCode).toBe('FORBIDDEN');
    }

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
              assigneeUserId: otherUser,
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
    expect(allAdaptersFlow.status).toBe('ok');
    if (allAdaptersFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: allAdaptersFlow.value.id }, { orgId, actor: asUser(owner) });

    const allOk = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: allAdaptersFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(allOk.status).toBe('ok');
    if (allOk.status !== 'ok') throw new Error('expected ok');
    expect(allOk.value.status).toBe('succeeded');
    expect(allOk.value.stepsExecuted).toBe(8);

    // Also test kernel.calendar.leave_block_add via hr.leave.approved.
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
    expect(leaveFlow.status).toBe('ok');
    if (leaveFlow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: leaveFlow.value.id }, { orgId, actor: asUser(owner) });

    const leaveOk = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leaveFlow.value.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.leave.approved',
        rawPayload: { leaveId: leaveRequestId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(leaveOk.status).toBe('ok');
    if (leaveOk.status !== 'ok') throw new Error('expected ok');
    expect(leaveOk.value.status).toBe('succeeded');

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
