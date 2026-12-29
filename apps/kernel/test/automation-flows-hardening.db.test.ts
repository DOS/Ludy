// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Ludy Flows hardening (#13615, Refs #13365):
//   - kernel.flow.enable refuses drafts missing required step targets (channel, project, deal stage, assignee)
//   - kernel.flow.update refuses stripping a required step target on a live enabled flow
//   - kernel.flow.install_template refuses a second non-archived copy (including under concurrency) and allows reinstall after archive
//   - kernel.flow.install_template stores localized English vs Vietnamese template title and description
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  FLOW_STARTER_TEMPLATE_BY_KEY,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows hardening: enable target checks, duplicate template guard & locale (#13615)', () => {
  const dbName = `ludy_test_flows_13615_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let owner = '';
  let secondAdmin = '';
  let orgId = '';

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

    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';

    const pool = createPool({ connectionString: url.toString(), max: 8 });
    pools.push(pool);
    const db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...kernelCommands,
        ...crmCommands,
        ...financeCommands,
        ...messengerCommands,
        ...projectsCommands,
        ...signCommands,
      ],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...financeQueries,
        ...messengerQueries,
        ...projectsQueries,
        ...signQueries,
      ],
    });

    owner = await upsertIdentity(db, {
      issuer: 'flows-13615-test',
      subject: randomUUID(),
      email: 'owner@flows-13615.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(db, {
      issuer: 'flows-13615-test',
      subject: randomUUID(),
      email: 'admin2@flows-13615.test',
      name: 'Admin Two',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Hardening Org'));

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [orgId, secondAdmin],
      );
    });
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('refuses enabling a draft missing channel, project, deal stage, or assignee target until configured', async () => {
    // 1. Template installed when org has no Messenger channel or project stays draft and cannot be enabled yet.
    const draftTpl = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'meeting_minutes_followup_tasks',
        enable: true,
      },
      { orgId, actor: asUser(owner) },
    );
    expect(draftTpl.status).toBe('draft');

    await expect(
      app.execute('kernel.flow.enable', { flowId: draftTpl.id }, { orgId, actor: asUser(owner) }),
    ).rejects.toMatchObject({
      code: 'FLOW_TARGETS_INCOMPLETE',
      status: 422,
    });

    // 2. Draft missing deal stage on crm.flow.move_deal is refused on enable.
    const missingStageFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Incomplete move deal draft',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        steps: [
          {
            id: 'move',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            config: { dealId: '{{trigger.deal.id}}' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await expect(
      app.execute('kernel.flow.enable', { flowId: missingStageFlow.id }, { orgId, actor: asUser(owner) }),
    ).rejects.toMatchObject({
      code: 'FLOW_TARGETS_INCOMPLETE',
      status: 422,
    });

    // 3. Draft missing assigneeUserId (blank string) on kernel.flow.assign_conversation is refused on enable.
    const missingAssigneeFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Incomplete assign conversation draft',
        triggerType: 'event',
        triggerEvent: 'kernel.conversation.inbound_recorded',
        steps: [
          {
            id: 'assign',
            kind: 'action',
            actionType: 'kernel.flow.assign_conversation',
            config: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: '' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await expect(
      app.execute('kernel.flow.enable', { flowId: missingAssigneeFlow.id }, { orgId, actor: asUser(owner) }),
    ).rejects.toMatchObject({
      code: 'FLOW_TARGETS_INCOMPLETE',
      status: 422,
    });

    // 3b. Whitespace-padded UUIDs and malformed empty-segment template tokens are also refused on enable.
    const paddedTargetFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Padded channel UUID draft',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'post_padded',
            kind: 'action',
            actionType: 'messenger.message.system_post',
            config: { channelId: ` ${randomUUID()} `, body: 'Padded id' },
          },
          {
            id: 'move_malformed_token',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            config: { dealId: '{{trigger.deal.id}}', stageId: '{{trigger..}}' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await expect(
      app.execute('kernel.flow.enable', { flowId: paddedTargetFlow.id }, { orgId, actor: asUser(owner) }),
    ).rejects.toMatchObject({
      code: 'FLOW_TARGETS_INCOMPLETE',
      status: 422,
    });

    // 4. Once valid targets are saved via update, enable succeeds; clearing target while enabled is also refused.
    const channelId = randomUUID();
    const projectId = randomUUID();
    const updated = await app.execute<FlowView>(
      'kernel.flow.update',
      {
        flowId: draftTpl.id,
        steps: [
          {
            id: 'create_followup_task',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId, title: 'Follow up after meeting' },
          },
          {
            id: 'post_recap',
            kind: 'action',
            actionType: 'messenger.message.system_post',
            config: { channelId, body: 'Meeting recap posted' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    expect(updated.status).toBe('draft');

    const enabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: draftTpl.id },
      { orgId, actor: asUser(owner) },
    );
    expect(enabled.status).toBe('enabled');

    await expect(
      app.execute(
        'kernel.flow.update',
        {
          flowId: draftTpl.id,
          steps: [
            {
              id: 'create_followup_task',
              kind: 'action',
              actionType: 'projects.flow.create_task',
              config: { projectId: '', title: 'Follow up after meeting' },
            },
          ],
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'FLOW_TARGETS_INCOMPLETE',
      status: 422,
    });
  });

  it('refuses a second non-archived copy of a template (sequential and concurrent) and allows reinstall after archive', async () => {
    const templateKey = 'hr_leave_calendar_block';

    // Concurrent installs from two admins serialize via advisory lock: exactly 1 succeeds and 1 gets 409 conflict.
    const results = await Promise.allSettled([
      app.execute<FlowView>(
        'kernel.flow.install_template',
        { templateKey, enable: false },
        { orgId, actor: asUser(owner) },
      ),
      app.execute<FlowView>(
        'kernel.flow.install_template',
        { templateKey, enable: false },
        { orgId, actor: asUser(secondAdmin) },
      ),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<FlowView> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({
      code: 'FLOW_TEMPLATE_ALREADY_INSTALLED',
      status: 409,
    });

    // Sequential duplicate install is also refused.
    await expect(
      app.execute(
        'kernel.flow.install_template',
        { templateKey, enable: false },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'FLOW_TEMPLATE_ALREADY_INSTALLED',
      status: 409,
    });

    const firstId = fulfilled[0]!.value.id;

    // Archiving the existing copy allows installing a fresh copy of the template.
    await app.execute('kernel.flow.archive', { flowId: firstId }, { orgId, actor: asUser(owner) });

    const reinstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey, enable: false },
      { orgId, actor: asUser(owner) },
    );
    expect(reinstalled.id).not.toBe(firstId);
    expect(reinstalled.templateKey).toBe(templateKey);
    expect(reinstalled.status).toBe('draft');

    // kernel.flow.create with the same templateKey as an installed flow is also refused (gallery quick-create / customize path).
    await expect(
      app.execute(
        'kernel.flow.create',
        {
          name: 'Duplicate via create',
          templateKey,
          triggerType: 'event',
          triggerEvent: 'hr.leave.approved',
          steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'FLOW_TEMPLATE_ALREADY_INSTALLED',
      status: 409,
    });

    // Concurrent kernel.flow.create calls with the same templateKey also serialize and allow only 1 copy.
    const createKey = 'booking_scheduled_prep_brief';
    const createResults = await Promise.allSettled([
      app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: 'Booking prep A',
          templateKey: createKey,
          triggerType: 'event',
          triggerEvent: 'crm.booking.scheduled',
          steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
        },
        { orgId, actor: asUser(owner) },
      ),
      app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: 'Booking prep B',
          templateKey: createKey,
          triggerType: 'event',
          triggerEvent: 'crm.booking.scheduled',
          steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
        },
        { orgId, actor: asUser(secondAdmin) },
      ),
    ]);
    const createdOk = createResults.filter((r): r is PromiseFulfilledResult<FlowView> => r.status === 'fulfilled');
    const createdErr = createResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(createdOk).toHaveLength(1);
    expect(createdErr).toHaveLength(1);
    expect(createdErr[0]!.reason).toMatchObject({
      code: 'FLOW_TEMPLATE_ALREADY_INSTALLED',
      status: 409,
    });
  });

  it('stores English title and description when locale is en, and Vietnamese by default', async () => {
    const enKey = 'deal_won_handoff';
    const viKey = 'quote_accepted_kickoff';
    const enSpec = FLOW_STARTER_TEMPLATE_BY_KEY.get(enKey)!;
    const viSpec = FLOW_STARTER_TEMPLATE_BY_KEY.get(viKey)!;

    const enInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: enKey, locale: 'en', enable: false },
      { orgId, actor: asUser(owner) },
    );
    expect(enInstalled.name).toBe(enSpec.titleEn);
    expect(enInstalled.description).toBe(enSpec.descriptionEn);

    const viInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: viKey, enable: false },
      { orgId, actor: asUser(owner) },
    );
    expect(viInstalled.name).toBe(viSpec.titleVi);
    expect(viInstalled.description).toBe(viSpec.descriptionVi);
  });
});
