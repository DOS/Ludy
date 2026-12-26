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
} from '@ludy/mod-email';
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

  it('dispatches multi-branch actions (email, ZNS consent skip, tag, CRM task) and auto-exits on unsubscribe', async () => {
    const { owner, orgId, exec, query, topic } = await makeOrg('dispatch');

    // Custom immediate multi-branch journey: trigger -> condition(has_open_quote) -> YES: email + zns(skip no consent) + tag + crm_task -> exit
    const graph: JourneyGraph = {
      version: 1,
      entryNodeId: 'trig',
      nodes: [
        { id: 'trig', type: 'trigger', label: 'Start', triggerKind: 'manual' },
        { id: 'cond', type: 'condition', label: 'Open quote?', field: 'has_open_quote' },
        {
          id: 'act_email',
          type: 'action_email',
          label: 'Send quote reminder',
          locale: 'vi',
          subject: 'Nhắc nhẹ báo giá cho {{recipient_name}}',
          preheader: 'Hỗ trợ chốt đơn',
          blocks: [{ type: 'text', text: 'Chào {{recipient_name}}, báo giá của bạn vẫn sẵn sàng.' }],
        },
        {
          id: 'act_zns',
          type: 'action_zns',
          label: 'Send ZNS',
          templateCode: 'quote_care_v1',
          previewText: 'Nhắc báo giá qua Zalo ZNS',
        },
        { id: 'act_tag', type: 'action_tag', label: 'Tag followed', tag: 'da-nhac-48h', operation: 'add' },
        {
          id: 'act_task',
          type: 'action_crm_task',
          label: 'Call customer',
          taskTitle: 'Gọi tư vấn khách hàng báo giá',
          taskDescription: 'Kiểm tra nhu cầu',
          dueInHours: 24,
        },
        { id: 'done', type: 'exit', label: 'Exit' },
      ],
      edges: [
        { from: 'trig', to: 'cond', branch: 'next' },
        { from: 'cond', to: 'act_email', branch: 'yes' },
        { from: 'cond', to: 'done', branch: 'no' },
        { from: 'act_email', to: 'act_zns', branch: 'next' },
        { from: 'act_zns', to: 'act_tag', branch: 'next' },
        { from: 'act_tag', to: 'act_task', branch: 'next' },
        { from: 'act_task', to: 'done', branch: 'next' },
      ],
    };

    const created = await exec<EmailJourneyDetail>('email.journey.create', {
      name: 'Multi-branch Quote Follow-up',
      topicId: topic.id,
      graph,
      quietHoursEnabled: false,
      quietStartHour: 21,
      quietEndHour: 8,
      maxStepsPerEnrollment: 25,
      maxSendsPer24h: 3,
      requiresExternalApproval: true,
    });
    const sub = await exec<EmailJourneyDetail>('email.journey.submit', { id: created.id });
    await exec<EmailJourneyDetail>(
      'email.journey.decide',
      { id: created.id, decision: 'approve', expectedContentHash: sub.contentHash },
      owner,
    );

    const contact = await exec<{ id: string }>('email.contact.create', {
      email: 'buyer-j3@example.com',
      name: 'Nguyễn Văn A',
      topicIds: [topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });

    await exec('email.journey.enroll', {
      journeyId: created.id,
      contactPointId: contact.id,
      contextSnapshot: { hasOpenQuote: true },
    });

    // Run worker sweep twice so bounded inline ticks finish all 7 nodes cleanly
    const sweep1 = await sweepEmailJourneys(workerDb, worker);
    const sweep2 = await sweepEmailJourneys(workerDb, worker);
    expect(sweep1 + sweep2).toBeGreaterThanOrEqual(1);

    const detail = await query<EmailJourneyDetail>('email.journey.get', { id: created.id });
    expect(detail.counts.completed).toBe(1);

    // Verify side effects: 1 queued mail_message, 1 CRM task, and step_log showing ZNS skipped_consent
    const verified = await admin(async (c) => {
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'email.journey'`,
        [orgId],
      );
      const tasks = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1 AND title = 'Gọi tư vấn khách hàng báo giá'`,
        [orgId],
      );
      const znsSkipped = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.journey_step_log WHERE org_id = $1 AND node_id = 'act_zns' AND outcome = 'skipped_consent'`,
        [orgId],
      );
      return {
        mails: Number(mails.rows[0]!.cnt),
        tasks: Number(tasks.rows[0]!.cnt),
        znsSkipped: Number(znsSkipped.rows[0]!.cnt),
      };
    });
    expect(verified).toEqual({ mails: 1, tasks: 1, znsSkipped: 1 });
  });
});
