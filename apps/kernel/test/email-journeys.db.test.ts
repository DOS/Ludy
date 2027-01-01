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
  vietnamDayBounds,
  vietnamToday,
  vietnamYesterday,
  type EmailJourneyDetail,
  type EmailJourneyDryRunResult,
  type EmailMarketingStatus,
  type EmailTopic,
  type JourneyGraph,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  buildEmailCommands,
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
  let appPool!: pg.Pool;
  let workerPool!: pg.Pool;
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
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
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

  it('defers cap-hit and guard-paused journey enrollments smartly, deduplicates deferred_cap logs, and counts distinct stat.reached (#13215)', async () => {
    const { owner, orgId, exec, query, topic } = await makeOrg('cap-defer');
    const now = new Date();
    const todayVn = vietnamToday(now);
    const nextVnDayStart = vietnamDayBounds(todayVn).end;

    // Fix daily cap to 1 and mark warm-up already checked today so cap stays at 1.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, warmup_daily_cap, max_daily_cap, warmup_last_scaled_on)
         VALUES ($1, 1, 1, $2::date)
         ON CONFLICT (org_id) DO UPDATE
           SET warmup_daily_cap = 1, max_daily_cap = 1, warmup_last_scaled_on = $2::date`,
        [orgId, todayVn],
      ),
    );

    const graph: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send cap-tested mail',
          locale: 'vi',
          subject: 'Thư kiểm tra hạn mức cho {{recipient_name}}',
          preheader: 'Kiểm tra hạn mức',
          blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'act_email', branch: 'next' },
        { from: 'act_email', to: 'done', branch: 'next' },
      ],
    };

    const created = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Cap Defer Journey',
      topicId: topic.id,
      graph,
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 3,
      requiresExternalApproval: true,
    });
    const submitted = await exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
    await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: created.id, decision: 'approve', expectedContentHash: submitted.contentHash },
      owner,
    );

    const enrollmentIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const contact = await exec<{ id: string }>('email.contact.create', {
        email: `cap-contact-${i}@example.test`,
        name: `Khách ${i}`,
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      const enrolled = await exec<{ enrollment: { id: string } }>('email.journey.enroll', {
        journeyId: created.id,
        contactPointId: contact.id,
      });
      enrollmentIds.push(enrolled.enrollment.id);
    }

    // First sweep: 1 email queued & completed; 2 remaining enrollments deferred past the current Vietnam day with 1 deferred_cap row each.
    await sweepEmailJourneys(workerDb, worker);
    const afterFirstVnEnd = vietnamDayBounds(vietnamToday(new Date())).end;

    const afterFirst = await admin(async (c) => {
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.journey'`,
        [orgId],
      );
      const enrs = await c.query<{ id: string; status: string; current_node_id: string; next_run_at: Date | null }>(
        `SELECT id, status, current_node_id, next_run_at
           FROM ludy_email.journey_enrollment
          WHERE org_id = $1 AND journey_id = $2
          ORDER BY id ASC`,
        [orgId, created.id],
      );
      const logs = await c.query<{ enrollment_id: string; cnt: string }>(
        `SELECT enrollment_id, count(*)::text AS cnt
           FROM ludy_email.journey_step_log
          WHERE org_id = $1 AND journey_id = $2 AND node_id = 'act_email' AND outcome = 'deferred_cap'
          GROUP BY enrollment_id`,
        [orgId, created.id],
      );
      return { mails: Number(mails.rows[0]!.cnt), enrs: enrs.rows, logs: logs.rows };
    });

    expect(afterFirst.mails).toBe(1);
    const completedFirst = afterFirst.enrs.filter((e) => e.status === 'completed');
    const deferredFirst = afterFirst.enrs.filter((e) => e.status === 'active');
    expect(completedFirst).toHaveLength(1);
    expect(deferredFirst).toHaveLength(2);
    expect(afterFirst.logs).toHaveLength(2);
    for (const row of deferredFirst) {
      expect(row.current_node_id).toBe('act_email');
      expect(row.next_run_at).not.toBeNull();
      const nextMs = row.next_run_at!.getTime();
      expect(nextMs).toBeGreaterThanOrEqual(nextVnDayStart.getTime() + 60_000);
      expect(nextMs).toBeLessThanOrEqual(afterFirstVnEnd.getTime() + 10 * 60_000);
    }
    for (const log of afterFirst.logs) {
      expect(Number(log.cnt)).toBe(1);
    }

    // Re-trigger both deferred enrollments while still at cap -> bulk deferral updates both past Vietnam day end and inserts 0 duplicate deferred_cap rows.
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET next_run_at = now() - interval '1 minute'
          WHERE org_id = $1 AND journey_id = $2 AND status = 'active'`,
        [orgId, created.id],
      ),
    );
    const secondSweepProcessed = await sweepEmailJourneys(workerDb, worker);
    // Bulk-deferral skips dispatching the sibling enrollment in the same tick.
    expect(secondSweepProcessed).toBe(1);

    const afterSecond = await admin(async (c) => {
      const enrs = await c.query<{ id: string; next_run_at: Date | null }>(
        `SELECT id, next_run_at
           FROM ludy_email.journey_enrollment
          WHERE org_id = $1 AND journey_id = $2 AND status = 'active'`,
        [orgId, created.id],
      );
      const logs = await c.query<{ enrollment_id: string; cnt: string }>(
        `SELECT enrollment_id, count(*)::text AS cnt
           FROM ludy_email.journey_step_log
          WHERE org_id = $1 AND journey_id = $2 AND node_id = 'act_email' AND outcome = 'deferred_cap'
          GROUP BY enrollment_id`,
        [orgId, created.id],
      );
      return { enrs: enrs.rows, logs: logs.rows };
    });
    expect(afterSecond.enrs).toHaveLength(2);
    for (const row of afterSecond.enrs) {
      expect(row.next_run_at!.getTime()).toBeGreaterThanOrEqual(nextVnDayStart.getTime() + 60_000);
    }
    for (const log of afterSecond.logs) {
      expect(Number(log.cnt)).toBe(1);
    }

    // Lift cap and release one deferred enrollment so it now executes act_email (having both deferred_cap and executed rows).
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.marketing_setting
            SET warmup_daily_cap = 10, max_daily_cap = 10
          WHERE org_id = $1`,
        [orgId],
      ),
    );
    const releaseId = deferredFirst[0]!.id;
    const holdId = deferredFirst[1]!.id;
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET next_run_at = now() - interval '1 minute'
          WHERE org_id = $1 AND id = $2`,
        [orgId, releaseId],
      ),
    );
    await sweepEmailJourneys(workerDb, worker);

    // stat.reached must count distinct enrollments (3), not raw log rows (4 = 2 deferred_cap + 2 executed).
    const detail = await query<EmailJourneyDetail>('email.journey.get', { id: created.id });
    const emailStat = detail.nodeStats.find((s) => s.nodeId === 'act_email');
    expect(emailStat).toBeDefined();
    expect(emailStat!.reached).toBe(3);
    expect(emailStat!.executed).toBe(2);
    expect(emailStat!.deferred).toBe(2);

    // Guard pause defers by at least 6 hours and still avoids duplicate consecutive deferred_cap rows.
    const beforePauseMs = Date.now();
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.marketing_setting
            SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'
          WHERE org_id = $1`,
        [orgId],
      ),
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET next_run_at = now() - interval '1 minute'
          WHERE org_id = $1 AND id = $2`,
        [orgId, holdId],
      ),
    );
    await sweepEmailJourneys(workerDb, worker);

    const afterPause = await admin(async (c) => {
      const enr = await c.query<{ next_run_at: Date | null }>(
        `SELECT next_run_at FROM ludy_email.journey_enrollment WHERE org_id = $1 AND id = $2`,
        [orgId, holdId],
      );
      const logs = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM ludy_email.journey_step_log
          WHERE org_id = $1 AND enrollment_id = $2 AND node_id = 'act_email' AND outcome = 'deferred_cap'`,
        [orgId, holdId],
      );
      return { nextRunAt: enr.rows[0]?.next_run_at ?? null, deferCount: Number(logs.rows[0]!.cnt) };
    });
    expect(afterPause.nextRunAt).not.toBeNull();
    expect(afterPause.nextRunAt!.getTime()).toBeGreaterThanOrEqual(beforePauseMs + 6 * 60 * 60_000);
    expect(afterPause.deferCount).toBe(1);
    expect(enrollmentIds).toHaveLength(3);

    // Quiet-hours journey covering midnight VN defers cap-hit contacts past the quiet window end on the next Vietnam day
    // instead of waking at midnight inside quiet hours, and keeps deferred_cap deduplicated even after a quiet-hours log.
    const quietOrg = await makeOrg('cap-quiet');
    const quietNow = new Date();
    const quietTodayVn = vietnamToday(quietNow);
    const quietNextDayStart = vietnamDayBounds(quietTodayVn).end;
    // Choose a window covering midnight VN (00:00) that excludes the current VN hour so cap deferral triggers deterministically.
    const currentVnHour = new Date(quietNow.getTime() + 7 * 3_600_000).getUTCHours();
    const qStart = currentVnHour >= 21 ? (currentVnHour + 1) % 24 : 21;
    const qEnd = currentVnHour >= 1 && currentVnHour < 8 ? currentVnHour : 8;
    const midnightCoveredAndNowActive = currentVnHour !== 0;
    if (midnightCoveredAndNowActive) {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_email.marketing_setting (org_id, warmup_daily_cap, max_daily_cap, warmup_last_scaled_on)
           VALUES ($1, 1, 1, $2::date)
           ON CONFLICT (org_id) DO UPDATE
             SET warmup_daily_cap = 1, max_daily_cap = 1, warmup_last_scaled_on = $2::date`,
          [quietOrg.orgId, quietTodayVn],
        ),
      );
      const qCreated = await quietOrg.exec<EmailJourneyDetail>('email.journey.create', {
        name: 'Quiet Hours Cap Journey',
        topicId: quietOrg.topic.id,
        graph,
        quietHoursEnabled: true,
        quietStartHour: qStart,
        quietEndHour: qEnd,
        maxStepsPerEnrollment: 25,
        maxSendsPer24h: 3,
        requiresExternalApproval: true,
      });
      const qSub = await quietOrg.exec<EmailJourneyDetail>('email.journey.submit', { id: qCreated.id });
      await quietOrg.exec<EmailJourneyDetail>(
        'email.journey.decide',
        { id: qCreated.id, decision: 'approve', expectedContentHash: qSub.contentHash },
        quietOrg.owner,
      );
      for (let i = 1; i <= 2; i += 1) {
        const contact = await quietOrg.exec<{ id: string }>('email.contact.create', {
          email: `quiet-cap-${i}@example.test`,
          name: `Quiet ${i}`,
          topicIds: [quietOrg.topic.id],
          consentBasis: 'in_person',
          consentSource: 'front_desk',
        });
        await quietOrg.exec('email.journey.enroll', { journeyId: qCreated.id, contactPointId: contact.id });
      }
      await sweepEmailJourneys(workerDb, worker);
      const qDeferred = await admin((c) =>
        c.query<{ id: string; next_run_at: Date | null }>(
          `SELECT id, next_run_at
             FROM ludy_email.journey_enrollment
            WHERE org_id = $1 AND journey_id = $2 AND status = 'active'`,
          [quietOrg.orgId, qCreated.id],
        ),
      );
      expect(qDeferred.rows).toHaveLength(1);
      const deferredRow = qDeferred.rows[0]!;
      expect(deferredRow.next_run_at).not.toBeNull();
      expect(deferredRow.next_run_at!.getTime()).toBeGreaterThanOrEqual(
        quietNextDayStart.getTime() + qEnd * 3_600_000 + 60_000,
      );

      // Even if a deferred_quiet_hours log interleaves later on the same node, re-hitting daily cap does not add a 2nd deferred_cap row.
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_email.journey_step_log
             (org_id, journey_id, enrollment_id, node_id, node_type, step_index, outcome, next_node_id, detail)
           VALUES ($1, $2, $3, 'act_email', 'action_email', 2, 'deferred_quiet_hours', 'act_email', '{}'::jsonb)`,
          [quietOrg.orgId, qCreated.id, deferredRow.id],
        );
        await c.query(
          `UPDATE ludy_email.journey_enrollment
              SET next_run_at = now() - interval '1 minute'
            WHERE org_id = $1 AND id = $2`,
          [quietOrg.orgId, deferredRow.id],
        );
      });
      await sweepEmailJourneys(workerDb, worker);
      const qCapLogs = await admin((c) =>
        c.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
             FROM ludy_email.journey_step_log
            WHERE org_id = $1 AND enrollment_id = $2 AND node_id = 'act_email' AND outcome = 'deferred_cap'`,
          [quietOrg.orgId, deferredRow.id],
        ),
      );
      expect(Number(qCapLogs.rows[0]!.cnt)).toBe(1);
    }
  });

  it('caps per-org due claims so a noisy org with >50 enrollments cannot starve another org in the same sweep (#13215)', async () => {
    const orgA = await makeOrg('fair-a');
    const orgB = await makeOrg('fair-b');

    const simpleGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send fair mail',
          locale: 'vi',
          subject: 'Chào {{recipient_name}}',
          preheader: 'Fairness',
          blocks: [{ type: 'text', text: 'Nội dung kiểm tra công bằng.' }],
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'act_email', branch: 'next' },
        { from: 'act_email', to: 'done', branch: 'next' },
      ],
    };

    const createActiveJourney = async (org: Awaited<ReturnType<typeof makeOrg>>, name: string) => {
      const created = await org.exec<EmailJourneyDetail>('email.journey.create', {
        name,
        topicId: org.topic.id,
        graph: simpleGraph,
        quietHoursEnabled: false,
        quietStartHour: 21,
        quietEndHour: 8,
        maxStepsPerEnrollment: 25,
        maxSendsPer24h: 3,
        requiresExternalApproval: true,
      });
      const submitted = await org.exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
      await org.exec<EmailJourneyDetail>(
        'email.journey.decide',
        { id: created.id, decision: 'approve', expectedContentHash: submitted.contentHash },
        org.owner,
      );
      return created.id;
    };

    const journeyA = await createActiveJourney(orgA, 'Noisy Org A Journey');
    const journeyB = await createActiveJourney(orgB, 'Quiet Org B Journey');

    // Seed 55 due enrollments for Org A via real commands so contact_point, consent_event, and subscription invariants match production.
    const olderDue = new Date(Date.now() - 10 * 60_000);
    for (let i = 1; i <= 55; i += 1) {
      const contact = await orgA.exec<{ id: string }>('email.contact.create', {
        email: `noisy-${i}@example.test`,
        name: `Noisy Contact ${i}`,
        topicIds: [orgA.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      await orgA.exec('email.journey.enroll', {
        journeyId: journeyA,
        contactPointId: contact.id,
      });
    }
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET next_run_at = $3::timestamptz
          WHERE org_id = $1 AND journey_id = $2`,
        [orgA.orgId, journeyA, olderDue],
      ),
    );

    // Seed 1 due enrollment for Org B with a newer next_run_at (1 minute ago).
    const contactB = await orgB.exec<{ id: string }>('email.contact.create', {
      email: 'quiet-b@example.test',
      name: 'Khách B',
      topicIds: [orgB.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const enrolledB = await orgB.exec<{ enrollment: { id: string } }>('email.journey.enroll', {
      journeyId: journeyB,
      contactPointId: contactB.id,
    });
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET next_run_at = now() - interval '1 minute'
          WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, enrolledB.enrollment.id],
      ),
    );

    // Non-worker role (ludy_app) cannot execute the 2-arg claim helper either.
    await expect(
      appPool.query('SELECT * FROM ludy_email.journey_enrollments_due_claim(50, 10)'),
    ).rejects.toThrow(/permission denied/i);

    // Worker claim caps Org A at 10 rows and includes Org B's enrollment despite Org A having 55 older rows.
    const claimedTwoArg = await workerPool.query<{ org_id: string; enrollment_id: string }>(
      'SELECT org_id, enrollment_id FROM ludy_email.journey_enrollments_due_claim(50, 10)',
    );
    const orgACount = claimedTwoArg.rows.filter((r) => r.org_id === orgA.orgId).length;
    const orgBClaimed = claimedTwoArg.rows.some((r) => r.enrollment_id === enrolledB.enrollment.id);
    expect(orgACount).toBe(10);
    expect(orgBClaimed).toBe(true);

    // 1-arg wrapper applies the same default per-org cap (10).
    const claimedOneArg = await workerPool.query<{ org_id: string; enrollment_id: string }>(
      'SELECT org_id, enrollment_id FROM ludy_email.journey_enrollments_due_claim(50)',
    );
    expect(claimedOneArg.rows.filter((r) => r.org_id === orgA.orgId).length).toBe(10);
    expect(claimedOneArg.rows.some((r) => r.enrollment_id === enrolledB.enrollment.id)).toBe(true);

    // One sweepEmailJourneys tick completes Org B's enrollment without starvation.
    await sweepEmailJourneys(workerDb, worker);

    const orgBResult = await admin(async (c) => {
      const enr = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.journey_enrollment WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, enrolledB.enrollment.id],
      );
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.journey'`,
        [orgB.orgId],
      );
      return { status: enr.rows[0]?.status, mails: Number(mails.rows[0]!.cnt) };
    });
    expect(orgBResult).toEqual({ status: 'completed', mails: 1 });

    // Clean up remaining Org A enrollments so later tests in this shared DB do not sweep them.
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.journey_enrollment
            SET status = 'paused', next_run_at = NULL
          WHERE org_id = $1 AND journey_id = $2 AND status = 'active'`,
        [orgA.orgId, journeyA],
      ),
    );
  });

  it('progresses warm-up cap for journey-only orgs under the same health limits (#13215)', async () => {
    const now = new Date();
    const todayVn = vietnamToday(now);
    const yesterdayVn = vietnamYesterday(now);
    const { start: yesterdayStart } = vietnamDayBounds(yesterdayVn);
    const yesterdayNoon = new Date(yesterdayStart.getTime() + 12 * 3_600_000);
    const threeDaysAgo = new Date(yesterdayStart.getTime() - 2 * 86_400_000 + 12 * 3_600_000);

    const warmupGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send warm-up mail',
          locale: 'vi',
          subject: 'Chào {{recipient_name}}',
          preheader: 'Warm-up',
          blocks: [{ type: 'text', text: 'Email hành trình.' }],
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'act_email', branch: 'next' },
        { from: 'act_email', to: 'done', branch: 'next' },
      ],
    };

    async function setupJourneyWarmupOrg(tag: string) {
      const org = await makeOrg(`j-warmup-${tag}`);
      const created = await org.exec<EmailJourneyDetail>('email.journey.create', {
        name: `Journey Warmup ${tag}`,
        topicId: org.topic.id,
        graph: warmupGraph,
        quietHoursEnabled: false,
        quietStartHour: 21,
        quietEndHour: 8,
        maxStepsPerEnrollment: 25,
        maxSendsPer24h: 3,
        requiresExternalApproval: true,
      });
      const submitted = await org.exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
      await org.exec<EmailJourneyDetail>(
        'email.journey.decide',
        { id: created.id, decision: 'approve', expectedContentHash: submitted.contentHash },
        org.owner,
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_email.marketing_setting (org_id, warmup_daily_cap, warmup_last_scaled_on)
           VALUES ($1, 50, $2::date)
           ON CONFLICT (org_id) DO UPDATE SET warmup_daily_cap = 50, warmup_last_scaled_on = $2::date`,
          [org.orgId, yesterdayVn],
        ),
      );
      const contact = await org.exec<{ id: string }>('email.contact.create', {
        email: `j-warmup-${tag}@example.test`,
        name: `Warmup ${tag}`,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      await org.exec('email.journey.enroll', {
        journeyId: created.id,
        contactPointId: contact.id,
      });
      return org;
    }

    async function seedJourneyMessages(orgId: string, count: number, sentAt: Date, hardBounces = 0) {
      const ids = Array.from({ length: count }, () => randomUUID());
      const hashes = ids.map((id) => sha256Hex(`${orgId}-${id}`));
      const headers = ids.map((id) => `<${id}@example.test>`);
      const bounceIds = ids.slice(0, hardBounces);
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, message_id_header, status, created_at, updated_at)
           SELECT $1::uuid, u.id, 'marketing', 'email.journey', 'email.journey', u.to_hash, u.header, 'sending', $5::timestamptz, $5::timestamptz
             FROM UNNEST($2::uuid[], $3::text[], $4::text[]) AS u(id, to_hash, header)`,
          [orgId, ids, hashes, headers, sentAt],
        );
        await c.query(
          `UPDATE ludy_kernel.mail_message
              SET status = 'sent', sent_at = $3::timestamptz, updated_at = $3::timestamptz
            WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
          [orgId, ids, sentAt],
        );
        await c.query(
          `UPDATE ludy_kernel.mail_message
              SET status = CASE WHEN id = ANY($3::uuid[]) THEN 'bounced' ELSE 'delivered' END,
                  updated_at = $4::timestamptz
            WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
          [orgId, ids, bounceIds, sentAt],
        );
        if (hardBounces > 0) {
          const eventIds = bounceIds.map((id) => `ev-${id}`);
          await c.query(
            `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at)
             SELECT $1::uuid, u.msg_id, 'resend', u.ev_id, 'bounce_hard', $4::timestamptz
               FROM UNNEST($2::uuid[], $3::text[]) AS u(msg_id, ev_id)`,
            [orgId, bounceIds, eventIds, sentAt],
          );
        }
      });
    }

    // 1) Clean journey-only org (25 delivered email.journey sends yesterday, 0 campaigns) scales 50 -> 100.
    const cleanOrg = await setupJourneyWarmupOrg('clean');
    await seedJourneyMessages(cleanOrg.orgId, 25, yesterdayNoon, 0);
    await sweepEmailJourneys(workerDb, worker);

    const cleanStatus = await cleanOrg.query<EmailMarketingStatus>('email.marketing.status');
    expect(cleanStatus.setting.warmupDailyCap).toBe(100);
    const cleanLastScaled = await admin((c) =>
      c.query<{ last_scaled: string }>(
        `SELECT warmup_last_scaled_on::text AS last_scaled FROM ludy_email.marketing_setting WHERE org_id = $1`,
        [cleanOrg.orgId],
      ),
    );
    expect(cleanLastScaled.rows[0]?.last_scaled).toBe(todayVn);

    // 2) Dirty journey-only org (50 sends yesterday with 3 hard bounces = 6% >= 5%, while 7-day rolling rate < 5%) stays at 50.
    const dirtyOrg = await setupJourneyWarmupOrg('dirty');
    await seedJourneyMessages(dirtyOrg.orgId, 100, threeDaysAgo, 0);
    await seedJourneyMessages(dirtyOrg.orgId, 50, yesterdayNoon, 3);
    await sweepEmailJourneys(workerDb, worker);

    const dirtyStatus = await dirtyOrg.query<EmailMarketingStatus>('email.marketing.status');
    expect(dirtyStatus.setting.guardPausedAt).toBeNull();
    expect(dirtyStatus.setting.warmupDailyCap).toBe(50);
  });

  it('validates fast-path deferral hints and re-checks live guard/cap/quota state on email.journey.dispatch_enrollment (#14326)', async () => {
    const org = await makeOrg('defer-val-14326');
    const simpleGraph: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send email',
          locale: 'vi',
          subject: 'Chào {{recipient_name}}',
          preheader: 'Kiểm tra defer',
          blocks: [{ type: 'text', text: 'Nội dung kiểm tra.' }],
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'act_email', branch: 'next' },
        { from: 'act_email', to: 'done', branch: 'next' },
      ],
    };

    const created = await org.exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Journey Defer Validation 14326',
      topicId: org.topic.id,
      graph: simpleGraph,
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 3,
      requiresExternalApproval: true,
    });
    const sub = await org.exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
    await org.exec<EmailJourneyDetail>('email.journey.decide', {
      id: created.id,
      decision: 'approve',
      expectedContentHash: sub.contentHash,
    });

    const enrollDue = async (email: string) => {
      const contact = await org.exec<{ id: string }>('email.contact.create', {
        email,
        name: email,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      const enrolled = await org.exec<{ enrollment: { id: string } }>('email.journey.enroll', {
        journeyId: created.id,
        contactPointId: contact.id,
      });
      await admin((c) =>
        c.query(
          `UPDATE ludy_email.journey_enrollment
              SET next_run_at = now() - interval '1 minute'
            WHERE org_id = $1 AND id = $2`,
          [org.orgId, enrolled.enrollment.id],
        ),
      );
      return enrolled.enrollment.id;
    };

    const seedCurrentMonthMessage = async (orgId: string) => {
      const msgId = randomUUID();
      const now = new Date();
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, message_id_header, status, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, 'marketing', 'email.journey', 'email.journey', $3, $4, 'sending', $5::timestamptz, $5::timestamptz)`,
          [orgId, msgId, sha256Hex(`${orgId}-${msgId}`), `<${msgId}@example.test>`, now],
        );
        await c.query(
          `UPDATE ludy_kernel.mail_message
              SET status = 'sent', sent_at = $3::timestamptz, updated_at = $3::timestamptz
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, msgId, now],
        );
        await c.query(
          `UPDATE ludy_kernel.mail_message
              SET status = 'delivered', updated_at = $3::timestamptz
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, msgId, now],
        );
      });
    };

    const latestAuditFastPath = async (enrollmentId: string) => {
      const res = await admin((c) =>
        c.query<{ fast_path: string | null; defer_reason: string | null }>(
          `SELECT detail->>'fastPath' AS fast_path, detail->>'deferReason' AS defer_reason
             FROM ludy_kernel.audit_event
            WHERE org_id = $1
              AND command = 'email.journey.dispatch_enrollment'
              AND target_id = $2
            ORDER BY occurred_at DESC
            LIMIT 1`,
          [org.orgId, enrollmentId],
        ),
      );
      return res.rows[0] ?? null;
    };

    const sweepActor = { type: 'system', component: 'email.journey' } as const;
    const vnDayEnd = vietnamDayBounds(vietnamToday(new Date())).end;
    const enrUnpaired = await enrollDue('j-defer-unpaired@example.test');

    // 1. Unpaired reason/until parameters are rejected.
    await expect(
      worker.execute(
        'email.journey.dispatch_enrollment',
        { enrollmentId: enrUnpaired, orgEmailDeferReason: 'guard_paused' },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      worker.execute(
        'email.journey.dispatch_enrollment',
        { enrollmentId: enrUnpaired, orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString() },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // 2. Far-future orgEmailDeferUntil exceeding allowed window is rejected for all three reasons.
    await expect(
      worker.execute(
        'email.journey.dispatch_enrollment',
        {
          enrollmentId: enrUnpaired,
          orgEmailDeferReason: 'guard_paused',
          orgEmailDeferUntil: new Date(Date.now() + 7 * 60 * 60_000).toISOString(),
        },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      worker.execute(
        'email.journey.dispatch_enrollment',
        {
          enrollmentId: enrUnpaired,
          orgEmailDeferReason: 'daily_cap',
          orgEmailDeferUntil: new Date(vnDayEnd.getTime() + 60 * 60_000).toISOString(),
        },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      worker.execute(
        'email.journey.dispatch_enrollment',
        {
          enrollmentId: enrUnpaired,
          orgEmailDeferReason: 'monthly_cap',
          orgEmailDeferUntil: new Date(vnDayEnd.getTime() + 60 * 60_000).toISOString(),
        },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // 3. Valid-window guard_paused hint when guard is NOT paused falls through and sends email.
    const unpausedRes = await worker.execute<{ action: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrUnpaired,
        orgEmailDeferReason: 'guard_paused',
        orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(unpausedRes.action).toBe('completed');

    // 4. Valid-window daily_cap hint when under daily cap falls through and sends email.
    const enrDaily = await enrollDue('j-defer-daily@example.test');
    const underDailyRes = await worker.execute<{ action: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrDaily,
        orgEmailDeferReason: 'daily_cap',
        orgEmailDeferUntil: vnDayEnd.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(underDailyRes.action).toBe('completed');

    // 5. Valid-window monthly_cap hint when under monthly cap falls through and sends email.
    const enrMonthlyUnder = await enrollDue('j-defer-monthly-under@example.test');
    const underMonthlyRes = await worker.execute<{ action: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrMonthlyUnder,
        orgEmailDeferReason: 'monthly_cap',
        orgEmailDeferUntil: vnDayEnd.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(underMonthlyRes.action).toBe('completed');

    // 6. Monthly cap reached -> fast-path defers; raising monthly_send_cap -> falls through and completes.
    await seedCurrentMonthMessage(org.orgId);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, monthly_send_cap)
         VALUES ($1, 1)
         ON CONFLICT (org_id) DO UPDATE SET monthly_send_cap = 1`,
        [org.orgId],
      ),
    );
    const enrMonthlyOver = await enrollDue('j-defer-monthly-over@example.test');
    const monthlyDeferred = await worker.execute<{ action: string; deferReason?: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrMonthlyOver,
        orgEmailDeferReason: 'monthly_cap',
        orgEmailDeferUntil: vnDayEnd.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(monthlyDeferred.action).toBe('deferred');
    expect(monthlyDeferred.deferReason).toBe('monthly_cap');
    expect(await latestAuditFastPath(enrMonthlyOver)).toEqual({ fast_path: 'true', defer_reason: 'monthly_cap' });

    await admin(async (c) => {
      await c.query(`UPDATE ludy_email.marketing_setting SET monthly_send_cap = 100 WHERE org_id = $1`, [org.orgId]);
      await c.query(
        `UPDATE ludy_email.journey_enrollment SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, enrMonthlyOver],
      );
    });
    const afterCapRaise = await worker.execute<{ action: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrMonthlyOver,
        orgEmailDeferReason: 'monthly_cap',
        orgEmailDeferUntil: vnDayEnd.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(afterCapRaise.action).toBe('completed');

    // 7. Commercial hard quota reached -> fast-path monthly_cap deferral triggers even when org monthly_send_cap is high.
    const quotaWorker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...kernelCommands,
        ...buildEmailCommands({
          billingSnapshot: async () => ({
            kind: 'fresh',
            snapshot: { quotas: { outboundEmailsPerMonth: { soft: 0, hard: 1 } } },
          }),
        }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    });
    const enrQuota = await enrollDue('j-defer-quota@example.test');
    const quotaDeferred = await quotaWorker.execute<{ action: string; deferReason?: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrQuota,
        orgEmailDeferReason: 'monthly_cap',
        orgEmailDeferUntil: vnDayEnd.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(quotaDeferred.action).toBe('deferred');
    expect(quotaDeferred.deferReason).toBe('monthly_cap');
    expect(await latestAuditFastPath(enrQuota)).toEqual({ fast_path: 'true', defer_reason: 'monthly_cap' });

    // 8. Guard paused -> valid hint uses fast-path deferral; past hint is safely dropped (falls through to slow path).
    const enrGuard = await enrollDue('j-defer-guard@example.test');
    const enrPastHint = await enrollDue('j-defer-past@example.test');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
         VALUES ($1, now(), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
        [org.orgId],
      ),
    );
    const fastGuardDeferred = await worker.execute<{ action: string; deferReason?: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrGuard,
        orgEmailDeferReason: 'guard_paused',
        orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(fastGuardDeferred.action).toBe('deferred');
    expect(fastGuardDeferred.deferReason).toBe('guard_paused');
    expect(await latestAuditFastPath(enrGuard)).toEqual({ fast_path: 'true', defer_reason: 'guard_paused' });

    const pastHintRes = await worker.execute<{ action: string; deferReason?: string }>(
      'email.journey.dispatch_enrollment',
      {
        enrollmentId: enrPastHint,
        orgEmailDeferReason: 'guard_paused',
        orgEmailDeferUntil: new Date(Date.now() - 60_000).toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(pastHintRes.action).toBe('deferred');
    expect(pastHintRes.deferReason).toBe('guard_paused');
    const pastAudit = await latestAuditFastPath(enrPastHint);
    expect(pastAudit?.defer_reason).toBe('guard_paused');
    expect(pastAudit?.fast_path).not.toBe('true');

    await org.exec('email.journey.pause', { id: created.id });
  });
});
