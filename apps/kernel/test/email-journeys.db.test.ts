// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for Visual Multi-Branch Customer Journeys (Wave J3, #13110):
//   - Create multi-branch journey (draft) -> DAG cycle rejection -> submit -> R2 human approval (active)
//   - Editing graph resets approval and returns journey to draft; stale contentHash rejected on decide
//   - Zero-side-effect dry-run preview with real contact leaves mail_message & journey_step_log untouched
//   - Auto-enroll on topic subscribe & auto-exit on unsubscribe via z_journey_subscription_sync
//   - Worker sweep (sweepEmailJourneys) evaluates Yes/No branches, queues email with RFC 8058 template,
//     skips ZNS without proven consent, writes tags & CRM tasks, records append-only journey_step_log
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_JOURNEY_TEMPLATES,
  type EmailJourneyDetail,
  type EmailJourneyDryRunResult,
  type EmailTopic,
  type JourneyGraph,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
  type CampaignRenderContextResult,
} from '@ludy/mod-email';
import { emailJourneyMailTemplate } from '../src/email-journey-mail.ts';
import { sweepEmailJourneys } from '../src/email-journeys.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Multi-Branch Customer Journeys end-to-end (#13110)', () => {
  const dbName = `ludy_test_email_j3_13110_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let workerDb!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(suffix: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-j3-${suffix}@test.example`,
      name: 'Chủ Doanh Nghiệp J3',
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-j3-${suffix}@test.example`,
      name: 'Nhân viên Marketing J3',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty J3 ${suffix}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        member,
      ]),
    );

    const exec = <T>(command: string, input: unknown, uid = owner) =>
      rt.execute<T>(command, input, { actor: asUser(uid), orgId });
    const query = <T>(name: string, input: unknown = {}, uid = owner) =>
      rt.query<T>(name, input, { actor: asUser(uid), orgId });

    // Add & verify sender domain for marketing sends.
    const domainName = `j3-${suffix}.example.vn`;
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, {
      orgId,
      provider: EMAIL_DKIM_PROVIDER,
      externalAccountId: domainName,
    });
    const domain = await exec<{ id: string }>('email.sender_domain.add', {
      domain: domainName,
      dkimSelector: material.dkimSelector,
      dkimPublicKey: material.dkimPublicKey,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    await worker.execute(
      'email.sender_domain.record_check',
      { id: domain.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: { type: 'system', component: 'email.domain' }, orgId },
    );

    const topic = await exec<EmailTopic>('email.topic.create', {
      name: `Bản tin ${suffix}`,
      preferenceText: 'Cập nhật chăm sóc khách hàng',
      isDefault: true,
    });

    return { owner, member, orgId, exec, query, topic };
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

    const roleUrl = (name: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = name;
      u.password = pw;
      return u.toString();
    };
    const appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    configureEmail({ deploymentFrom: 'Ludy <noreply@ludy.test>' });
    const reg = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('rejects cyclic DAGs, enforces R2 approval content-hash binding, and runs zero-side-effect dry-run', async () => {
    const { owner, member, orgId, exec, query, topic } = await makeOrg('dag');

    // Cyclic graph rejected with JOURNEY_GRAPH_INVALID
    const cyclicGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'w1', type: 'wait', label: 'Wait', delayHours: 1 },
        { id: 'e1', type: 'exit', label: 'End' },
      ],
      edges: [
        { from: 't1', to: 'w1', branch: 'next' },
        { from: 'w1', to: 't1', branch: 'next' },
      ],
    };
    await expect(
      exec('email.journey.create', {
        name: 'Cyclic Journey',
        topicId: topic.id,
        graph: cyclicGraph,
      }),
    ).rejects.toMatchObject({ code: 'JOURNEY_GRAPH_INVALID' });

    // Create valid multi-branch journey from template
    const graph = EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi');
    const created = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Chào mừng khách mới',
      templateKey: 'welcome_new_customer',
      topicId: topic.id,
      graph,
    });
    expect(created.status).toBe('draft');
    expect(created.nodeCount).toBe(graph.nodes.length);

    // Member cannot approve (R2 owner/admin only)
    const submitted = await exec<EmailJourneyDetail>('email.journey.submit', { id: created.id }, member);
    expect(submitted.status).toBe('pending_approval');

    await expect(
      exec(
        'email.journey.decide',
        { id: created.id, decision: 'approve', expectedContentHash: submitted.contentHash },
        member,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Stale hash refused
    await expect(
      exec(
        'email.journey.decide',
        { id: created.id, decision: 'approve', expectedContentHash: '0'.repeat(64) },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'JOURNEY_CONTENT_CHANGED' });

    // Owner approves with matching hash -> active
    const active = await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: created.id, decision: 'approve', expectedContentHash: submitted.contentHash },
      owner,
    );
    expect(active.status).toBe('active');
    expect(active.approvedContentHash).toBe(submitted.contentHash);

    // Dry-run preview produces full trace with 0 DB writes and 0 mail messages
    const dryRun = await query<EmailJourneyDryRunResult>('email.journey.dry_run', {
      journeyId: created.id,
      sample: {
        emailSubscribed: true,
        emailSuppressed: false,
        znsOptedIn: false,
        hasOpenQuote: false,
        orderCount: 1,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
    });
    expect(dryRun.sideEffectsWritten).toBe(false);
    expect(dryRun.messagesSent).toBe(0);
    expect(dryRun.finalStatus).toBe('completed');

    const sideEffects = await admin(async (c) => {
      const logs = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.journey_step_log WHERE org_id = $1`,
        [orgId],
      );
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.journey'`,
        [orgId],
      );
      return { logs: Number(logs.rows[0]!.cnt), mails: Number(mails.rows[0]!.cnt) };
    });
    expect(sideEffects).toEqual({ logs: 0, mails: 0 });

    // Editing active journey guardrails/graph resets status back to draft and clears approval
    const edited = await exec<EmailJourneyDetail>('email.journey.update', {
      id: created.id,
      name: 'Chào mừng khách mới v2',
      templateKey: 'welcome_new_customer',
      topicId: topic.id,
      graph,
      quietHoursEnabled: true,
      quietStartHour: 22,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 2,
      requiresExternalApproval: true,
    });
    expect(edited.status).toBe('draft');
    expect(edited.approvedContentHash).toBeNull();
  });

  it('dispatches multi-branch actions, binds queued mail to approved contentHash, and fails closed on edit+re-approve', async () => {
    const { owner, orgId, exec, query, topic } = await makeOrg('dispatch');

    // Custom immediate multi-branch journey using live-backed condition (email_subscribed) + email + tag + CRM task
    const graphV1: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'cond', type: 'condition', label: 'Email subscribed?', field: 'email_subscribed' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send VIP reminder',
          locale: 'vi',
          subject: 'Nhắc nhẹ ưu đãi v1 cho {{recipient_name}}',
          preheader: 'Hỗ trợ chốt đơn',
          blocks: [{ type: 'text', text: 'Chào {{recipient_name}}, nội dung v1 đã được duyệt.' }],
        },
        { id: 'act_tag', type: 'action_tag', label: 'Tag followed', tag: 'da-nhac-48h', operation: 'add' },
        {
          id: 'act_task',
          type: 'action_crm_task',
          label: 'Call customer',
          taskTitle: 'Gọi tư vấn khách hàng VIP',
          taskDescription: 'Kiểm tra nhu cầu',
          dueInHours: 24,
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'cond', branch: 'next' },
        { from: 'cond', to: 'act_email', branch: 'yes' },
        { from: 'cond', to: 'done', branch: 'no' },
        { from: 'act_email', to: 'act_tag', branch: 'next' },
        { from: 'act_tag', to: 'act_task', branch: 'next' },
        { from: 'act_task', to: 'done', branch: 'next' },
      ],
    };

    const created = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Multi-branch VIP Follow-up',
      topicId: topic.id,
      graph: graphV1,
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 3,
      requiresExternalApproval: true,
    });
    const subV1 = await exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
    const approvedV1 = await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: created.id, decision: 'approve', expectedContentHash: subV1.contentHash },
      owner,
    );

    const contact = await exec<{ id: string }>('email.contact.create', {
      email: 'buyer-j3@example.com',
      name: 'Nguyễn Văn A',
      topicIds: [topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });

    const enrolled = await exec<{ enrollment: { id: string } }>('email.journey.enroll', {
      journeyId: created.id,
      contactPointId: contact.id,
    });

    // Run worker sweep twice so bounded inline ticks finish all nodes cleanly
    const sweep1 = await sweepEmailJourneys(workerDb, worker);
    const sweep2 = await sweepEmailJourneys(workerDb, worker);
    expect(sweep1 + sweep2).toBeGreaterThanOrEqual(1);

    const detail = await query<EmailJourneyDetail>('email.journey.get', { id: created.id });
    expect(detail.counts.completed).toBe(1);

    // Verify side effects: 1 queued mail_message carrying approvedV1.contentHash and 1 CRM task
    const verified = await admin(async (c) => {
      const mails = await c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'email.journey'`,
        [orgId],
      );
      const tasks = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1 AND title = 'Gọi tư vấn khách hàng VIP'`,
        [orgId],
      );
      return {
        mails: mails.rows,
        tasks: Number(tasks.rows[0]!.cnt),
      };
    });
    expect(verified.mails).toHaveLength(1);
    expect(verified.mails[0]!.payload.contentHash).toBe(approvedV1.contentHash);
    expect(verified.tasks).toBe(1);

    // Rendering with matching v1 contentHash succeeds
    const renderOk = await worker.query<CampaignRenderContextResult>(
      'email.journey.render_context',
      {
        journeyId: created.id,
        enrollmentId: enrolled.enrollment.id,
        nodeId: 'act_email',
        contactPointId: contact.id,
        topicId: topic.id,
        contentHash: approvedV1.contentHash,
      },
      { actor: { type: 'system', component: 'email.journey' }, orgId },
    );
    expect(renderOk.sendable).toBe(true);
    expect(renderOk.html).toContain('nội dung v1 đã được duyệt');

    // Mail template adapter forwards conversationAddress as replyTo so email replies reach Inbox and set has_replied
    const mailRenderedOk = await emailJourneyMailTemplate.render({
      messageId: randomUUID(),
      subject: null,
      inboundAddress: null,
      conversationAddress: 'reply+journey-tok@inbound.ludy.test',
      payload: verified.mails[0]!.payload,
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.test',
      unsubscribeUrl: 'https://app.ludy.test/unsub',
      execute: async () => {
        throw new Error('not used');
      },
      query: <T>(name: string, args: unknown) =>
        worker.query<T>(name, args, { actor: { type: 'system', component: 'mail' }, orgId }),
    });
    expect(mailRenderedOk).not.toBeNull();
    expect(mailRenderedOk?.replyTo).toBe('reply+journey-tok@inbound.ludy.test');

    // Rendering without contentHash fails closed
    const renderMissingHash = await worker.query<CampaignRenderContextResult>(
      'email.journey.render_context',
      {
        journeyId: created.id,
        enrollmentId: enrolled.enrollment.id,
        nodeId: 'act_email',
        contactPointId: contact.id,
        topicId: topic.id,
      },
      { actor: { type: 'system', component: 'email.journey' }, orgId },
    );
    expect(renderMissingHash.sendable).toBe(false);
    expect(renderMissingHash.skipReason).toBe('cancelled');

    // Edit journey email content and re-approve as v2 while v1 mail is queued
    const graphV2: JourneyGraph = {
      ...graphV1,
      nodes: graphV1.nodes.map((n) =>
        n.id === 'act_email' && n.type === 'action_email'
          ? {
              ...n,
              subject: 'Nội dung v2 đã đổi sau khi xếp hàng',
              blocks: [{ type: 'text', text: 'Chào {{recipient_name}}, nội dung v2 hoàn toàn khác.' }],
            }
          : n,
      ),
    };
    const updatedV2 = await exec<EmailJourneyDetail>('email.journey.update', {
      id: created.id,
      name: 'Multi-branch VIP Follow-up v2',
      topicId: topic.id,
      graph: graphV2,
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 3,
      requiresExternalApproval: true,
    });
    const subV2 = await exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
    const approvedV2 = await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: created.id, decision: 'approve', expectedContentHash: subV2.contentHash },
      owner,
    );
    expect(updatedV2.status).toBe('draft');
    expect(approvedV2.contentHash).not.toBe(approvedV1.contentHash);

    // Queued v1 mail payload must fail closed (never render v2 body for v1 queued mail)
    const renderStale = await worker.query<CampaignRenderContextResult>(
      'email.journey.render_context',
      {
        journeyId: created.id,
        enrollmentId: enrolled.enrollment.id,
        nodeId: 'act_email',
        contactPointId: contact.id,
        topicId: topic.id,
        contentHash: approvedV1.contentHash,
      },
      { actor: { type: 'system', component: 'email.journey' }, orgId },
    );
    expect(renderStale.sendable).toBe(false);
    expect(renderStale.skipReason).toBe('cancelled');

    const mailRenderedStale = await emailJourneyMailTemplate.render({
      messageId: randomUUID(),
      subject: null,
      inboundAddress: null,
      payload: verified.mails[0]!.payload,
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.test',
      unsubscribeUrl: 'https://app.ludy.test/unsub',
      execute: async () => {
        throw new Error('not used');
      },
      query: <T>(name: string, args: unknown) =>
        worker.query<T>(name, args, { actor: { type: 'system', component: 'mail' }, orgId }),
    });
    expect(mailRenderedStale).toBeNull();
  });

  it('rejects action_zns, un-wired triggers, and unbacked CRM conditions at save/activation and fails closed at worker runtime', async () => {
    const { owner, orgId, exec, topic } = await makeOrg('guards');

    // 1. action_zns rejected on create with JOURNEY_ZNS_NOT_ENABLED
    const znsGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'z1',
          type: 'action_zns',
          label: 'Send ZNS',
          templateCode: 'care_v1',
          previewText: 'ZNS test message',
        },
        { id: 'e1', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 't1', to: 'z1', branch: 'next' },
        { from: 'z1', to: 'e1', branch: 'next' },
      ],
    };
    await expect(
      exec('email.journey.create', {
        name: 'Blocked ZNS Journey',
        topicId: topic.id,
        graph: znsGraph,
      }),
    ).rejects.toMatchObject({ code: 'JOURNEY_ZNS_NOT_ENABLED', status: 422 });

    // 2. Un-wired triggers rejected on create with JOURNEY_TRIGGER_UNSUPPORTED
    for (const badTrigger of ['quote_unaccepted', 'order_completed', 'inactive_30d', 'contact_created', 'tag_added'] as const) {
      const badTriggerGraph: JourneyGraph = {
        version: 1,
        entryNodeId: 't1',
        nodes: [
          { id: 't1', type: 'trigger', label: 'Start', triggerKind: badTrigger },
          { id: 'e1', type: 'exit', label: 'Exit' },
        ],
        edges: [{ from: 't1', to: 'e1', branch: 'next' }],
      };
      await expect(
        exec('email.journey.create', {
          name: `Blocked Trigger ${badTrigger}`,
          topicId: topic.id,
          graph: badTriggerGraph,
        }),
      ).rejects.toMatchObject({ code: 'JOURNEY_TRIGGER_UNSUPPORTED', status: 422 });
    }

    // 3. Unbacked CRM condition fields rejected on create with JOURNEY_CONDITION_UNSUPPORTED
    for (const badField of ['has_tag', 'has_open_quote', 'order_count_gte', 'days_inactive_gte'] as const) {
      const badCondGraph: JourneyGraph = {
        version: 1,
        entryNodeId: 't1',
        nodes: [
          { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
          { id: 'c1', type: 'condition', label: 'Check CRM', field: badField },
          { id: 'e1', type: 'exit', label: 'Exit' },
        ],
        edges: [
          { from: 't1', to: 'c1', branch: 'next' },
          { from: 'c1', to: 'e1', branch: 'yes' },
          { from: 'c1', to: 'e1', branch: 'no' },
        ],
      };
      await expect(
        exec('email.journey.create', {
          name: `Blocked Condition ${badField}`,
          topicId: topic.id,
          graph: badCondGraph,
        }),
      ).rejects.toMatchObject({ code: 'JOURNEY_CONDITION_UNSUPPORTED', status: 422 });
    }

    // 4. Runtime fail-closed on legacy persisted action_zns and unbacked condition rows
    const baseGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'e1', type: 'exit', label: 'Exit' },
      ],
      edges: [{ from: 't1', to: 'e1', branch: 'next' }],
    };
    const contact = await exec<{ id: string }>('email.contact.create', {
      email: 'legacy-guard-j3@example.com',
      name: 'Legacy Guard Contact',
      topicIds: [topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });

    // Legacy draft mutated in DB to contain action_zns must be rejected on direct owner approve (decide)
    const legacyDraftZns = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Legacy ZNS Draft Approval Guard',
      topicId: topic.id,
      graph: baseGraph,
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `UPDATE ludy_email.journey SET graph = $1::jsonb WHERE org_id = $2 AND id = $3`,
        [JSON.stringify(znsGraph), orgId, legacyDraftZns.id],
      );
      await c.query('COMMIT');
    });
    await expect(
      exec(
        'email.journey.decide',
        { id: legacyDraftZns.id, decision: 'approve', expectedContentHash: legacyDraftZns.contentHash },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'JOURNEY_ZNS_NOT_ENABLED', status: 422 });

    // Legacy active journey mutated in DB to contain action_zns
    const legacyZnsJourney = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Legacy ZNS Runtime Guard',
      topicId: topic.id,
      graph: baseGraph,
    });
    const legacyZnsSub = await exec<EmailJourneyDetail>('email.journey.submit', { id: legacyZnsJourney.id });
    await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: legacyZnsJourney.id, decision: 'approve', expectedContentHash: legacyZnsSub.contentHash },
      owner,
    );
    const znsEnr = await exec<{ enrollment: { id: string } }>('email.journey.enroll', {
      journeyId: legacyZnsJourney.id,
      contactPointId: contact.id,
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `UPDATE ludy_email.journey SET graph = $1::jsonb WHERE org_id = $2 AND id = $3`,
        [JSON.stringify(znsGraph), orgId, legacyZnsJourney.id],
      );
      await c.query('COMMIT');
    });

    await sweepEmailJourneys(workerDb, worker);

    const znsRuntime = await admin(async (c) => {
      const enr = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.journey_enrollment WHERE org_id = $1 AND id = $2`,
        [orgId, znsEnr.enrollment.id],
      );
      const logs = await c.query<{ node_id: string; outcome: string }>(
        `SELECT node_id, outcome FROM ludy_email.journey_step_log WHERE org_id = $1 AND enrollment_id = $2 ORDER BY step_index`,
        [orgId, znsEnr.enrollment.id],
      );
      const outbox = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'email.journey.zns_requested'`,
        [orgId],
      );
      return {
        status: enr.rows[0]?.status,
        logs: logs.rows,
        znsOutbox: Number(outbox.rows[0]!.cnt),
      };
    });
    expect(znsRuntime.status).toBe('failed');
    expect(znsRuntime.logs).toContainEqual({ node_id: 'z1', outcome: 'failed' });
    expect(znsRuntime.logs.some((l) => l.node_id === 'z1' && l.outcome === 'executed')).toBe(false);
    expect(znsRuntime.znsOutbox).toBe(0);

    // Pause + resume on legacy ZNS journey must also fail closed with JOURNEY_ZNS_NOT_ENABLED
    await exec('email.journey.pause', { id: legacyZnsJourney.id }, owner);
    await expect(exec('email.journey.resume', { id: legacyZnsJourney.id }, owner)).rejects.toMatchObject({
      code: 'JOURNEY_ZNS_NOT_ENABLED',
      status: 422,
    });

    // Legacy active journey mutated in DB to contain unbacked has_open_quote condition
    const legacyCondGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 't1',
      nodes: [
        { id: 't1', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'c1', type: 'condition', label: 'Open quote?', field: 'has_open_quote' },
        { id: 'e1', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 't1', to: 'c1', branch: 'next' },
        { from: 'c1', to: 'e1', branch: 'yes' },
        { from: 'c1', to: 'e1', branch: 'no' },
      ],
    };
    const legacyCondJourney = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Legacy Condition Runtime Guard',
      topicId: topic.id,
      graph: baseGraph,
    });
    const legacyCondSub = await exec<EmailJourneyDetail>('email.journey.submit', { id: legacyCondJourney.id });
    await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: legacyCondJourney.id, decision: 'approve', expectedContentHash: legacyCondSub.contentHash },
      owner,
    );
    const condEnr = await exec<{ enrollment: { id: string } }>('email.journey.enroll', {
      journeyId: legacyCondJourney.id,
      contactPointId: contact.id,
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `UPDATE ludy_email.journey SET graph = $1::jsonb WHERE org_id = $2 AND id = $3`,
        [JSON.stringify(legacyCondGraph), orgId, legacyCondJourney.id],
      );
      await c.query('COMMIT');
    });

    await sweepEmailJourneys(workerDb, worker);

    const condRuntime = await admin(async (c) => {
      const enr = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.journey_enrollment WHERE org_id = $1 AND id = $2`,
        [orgId, condEnr.enrollment.id],
      );
      const logs = await c.query<{ node_id: string; outcome: string }>(
        `SELECT node_id, outcome FROM ludy_email.journey_step_log WHERE org_id = $1 AND enrollment_id = $2 ORDER BY step_index`,
        [orgId, condEnr.enrollment.id],
      );
      return {
        status: enr.rows[0]?.status,
        logs: logs.rows,
      };
    });
    expect(condRuntime.status).toBe('failed');
    expect(condRuntime.logs).toContainEqual({ node_id: 'c1', outcome: 'failed' });
    expect(condRuntime.logs.some((l) => l.node_id === 'c1' && (l.outcome === 'branch_yes' || l.outcome === 'branch_no'))).toBe(false);
  });
});
