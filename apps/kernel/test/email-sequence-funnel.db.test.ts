// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for sequence step-level funnel analytics (#10762):
//   - Multi-step funnel counts, 1-decimal rates, positive replies vs negative exits, preStep1Stopped
//   - Bounded dateRange and statusFilter slicing
//   - Cross-org isolation (404 SEQUENCE_NOT_FOUND for foreign org or unknown id)
//   - Post-30d mail_retention_purge stripped payload (payload = NULL) step attribution via ROW_NUMBER() fallback
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailSequenceDetail, EmailSequenceFunnel, EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Email sequence step-level funnel analytics (#10762)', () => {
  const dbName = `ludy_test_email_funnel_10762_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `owner-funnel-${suffix}@test.example`,
      name: 'Owner Funnel',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-funnel-${suffix}@test.example`,
      name: 'Viewer Funnel',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Funnel ${suffix}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
        orgId,
        viewer,
      ]),
    );

    const exec = <T>(command: string, input: unknown, uid = owner) =>
      rt.execute<T>(command, input, { actor: asUser(uid), orgId });
    const query = <T>(name: string, input: unknown = {}, uid = owner) =>
      rt.query<T>(name, input, { actor: asUser(uid), orgId });

    const domainName = `funnel-${suffix}.example.vn`;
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
      name: `Ban tin ${suffix}`,
      preferenceText: 'Nhan ban tin',
      isDefault: true,
    });

    const seq = await exec<EmailSequenceDetail>('email.sequence.create', {
      name: `Chuoi phan tich ${suffix}`,
      topicId: topic.id,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          locale: 'vi',
          subject: 'Buoc 1 chao mung',
          preheader: 'Ngay 0',
          blocks: [{ type: 'text', text: 'Xin chao {{recipient_name}}' }],
        },
        {
          stepOrder: 2,
          delayHours: 72,
          locale: 'vi',
          subject: 'Buoc 2 huong dan',
          preheader: 'Ngay 3',
          blocks: [{ type: 'text', text: 'Meo dung nhanh' }],
        },
        {
          stepOrder: 3,
          delayHours: 168,
          locale: 'vi',
          subject: 'Buoc 3 uu dai',
          preheader: 'Ngay 7',
          blocks: [{ type: 'text', text: 'Lien he neu can ho tro' }],
        },
      ],
    });

    return { orgId, owner, viewer, topic, seq, exec, query };
  }

  async function seedContactPoint(orgId: string, email: string): Promise<string> {
    const partyId = randomUUID();
    const cpId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', $3)`,
        [orgId, partyId, email],
      );
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm)
         VALUES ($1, $2, $3, 'email', $4)`,
        [orgId, cpId, partyId, email.toLowerCase()],
      );
    });
    return cpId;
  }

  async function seedEnrollment(args: {
    orgId: string;
    sequenceId: string;
    contactPointId: string;
    status: string;
    currentStep: number;
    enrolledAt: Date;
  }): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          args.orgId,
          id,
          args.sequenceId,
          args.contactPointId,
          args.status,
          args.currentStep,
          args.status === 'active' ? new Date(args.enrolledAt.getTime() + 72 * 3_600_000) : null,
          args.enrolledAt,
          args.status === 'completed' ? args.enrolledAt : null,
          args.status.startsWith('stopped_') ? args.enrolledAt : null,
        ],
      ),
    );
    return id;
  }

  async function seedSequenceMail(args: {
    orgId: string;
    enrollmentId: string;
    email: string;
    stepOrder: number;
    finalStatus: 'queued' | 'sent' | 'delivered' | 'bounced' | 'complained' | 'failed';
    createdAt: Date;
    stripPayload?: boolean;
    events?: readonly ('delivered' | 'bounce_hard' | 'bounce_soft' | 'complaint')[];
  }): Promise<string> {
    const id = randomUUID();
    const hash = createHash('sha256').update(args.email.trim().toLowerCase()).digest('hex');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at)
         VALUES ($1, $2, 'marketing', 'email.sequence', $3, 'email.sequence', $4, $5, $6, $7::jsonb, $8, 'queued', $9, $9)`,
        [
          args.orgId,
          id,
          args.enrollmentId,
          args.email.toLowerCase(),
          hash,
          `Step ${args.stepOrder}`,
          JSON.stringify({ enrollmentId: args.enrollmentId, stepOrder: args.stepOrder }),
          `<${id}@ludy.test>`,
          args.createdAt,
        ],
      );

      if (args.finalStatus === 'failed') {
        await c.query(`UPDATE ludy_kernel.mail_message SET status = 'failed' WHERE org_id = $1 AND id = $2`, [
          args.orgId,
          id,
        ]);
      } else if (args.finalStatus !== 'queued') {
        await c.query(`UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2`, [
          args.orgId,
          id,
        ]);
        await c.query(
          `UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
          [args.orgId, id, args.createdAt],
        );
        if (args.finalStatus !== 'sent') {
          await c.query(`UPDATE ludy_kernel.mail_message SET status = $3 WHERE org_id = $1 AND id = $2`, [
            args.orgId,
            id,
            args.finalStatus,
          ]);
        }
      }

      if (args.stripPayload) {
        // Simulate mail_retention_purge dropping to_address, subject, and payload after 30 days.
        await c.query(
          `UPDATE ludy_kernel.mail_message SET to_address = NULL, subject = NULL, payload = NULL WHERE org_id = $1 AND id = $2`,
          [args.orgId, id],
        );
      }

      for (let i = 0; i < (args.events?.length ?? 0); i += 1) {
        const kind = args.events![i]!;
        await c.query(
          `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at)
           VALUES ($1, $2, 'test_mail', $3, $4, $5)`,
          [args.orgId, id, `${id}-${kind}-${i}`, kind, args.createdAt],
        );
      }
    });
    return id;
  }

  beforeAll(async () => {
    configureEmail({ deploymentFrom: 'Ludy <noreply@ludy.test>' });
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    const appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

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

  it('computes step-level funnel metrics, respects date/status filters, enforces cross-org 404, and attributes stripped post-30d payloads via ROW_NUMBER()', async () => {
    const orgA = await makeOrg('orga');
    const orgB = await makeOrg('orgb');
    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 86_400_000);

    // 1) Completed enrollment from 45 days ago with post-30d stripped payloads (payload = NULL) across steps 1, 2, 3.
    const cpOld = await seedContactPoint(orgA.orgId, 'old-completed@example.com');
    const enrOld = await seedEnrollment({
      orgId: orgA.orgId,
      sequenceId: orgA.seq.id,
      contactPointId: cpOld,
      status: 'completed',
      currentStep: 3,
      enrolledAt: daysAgo(45),
    });
    await seedSequenceMail({
      orgId: orgA.orgId,
      enrollmentId: enrOld,
      email: 'old-completed@example.com',
      stepOrder: 1,
      finalStatus: 'delivered',
      createdAt: daysAgo(45),
      stripPayload: true,
      events: ['delivered', 'delivered'], // duplicate delivered events must count once
    });
    await seedSequenceMail({
      orgId: orgA.orgId,
      enrollmentId: enrOld,
      email: 'old-completed@example.com',
      stepOrder: 2,
      finalStatus: 'delivered',
      createdAt: daysAgo(42),
      stripPayload: true,
      events: ['delivered'],
    });
    await seedSequenceMail({
      orgId: orgA.orgId,
      enrollmentId: enrOld,
      email: 'old-completed@example.com',
      stepOrder: 3,
      finalStatus: 'delivered',
      createdAt: daysAgo(38),
      stripPayload: true,
      events: ['delivered'],
    });

    // 2) Recent enrollments (within 5 days): 2 completed, 1 replied at step 1, 1 unsubscribed at step 2, 1 active waiting for step 2, 1 pre-step-1 manual stop.
    const recentSpecs: Array<{
      email: string;
      status: string;
      currentStep: number;
      steps: Array<{ order: number; finalStatus: 'delivered' | 'bounced'; events: ('delivered' | 'bounce_hard')[] }>;
    }> = [
      {
        email: 'c1@example.com',
        status: 'completed',
        currentStep: 3,
        steps: [
          { order: 1, finalStatus: 'delivered', events: ['delivered'] },
          { order: 2, finalStatus: 'delivered', events: ['delivered'] },
          { order: 3, finalStatus: 'delivered', events: ['delivered'] },
        ],
      },
      {
        email: 'c2@example.com',
        status: 'completed',
        currentStep: 3,
        steps: [
          { order: 1, finalStatus: 'delivered', events: ['delivered'] },
          { order: 2, finalStatus: 'delivered', events: ['delivered'] },
          { order: 3, finalStatus: 'delivered', events: ['delivered'] },
        ],
      },
      {
        email: 'replied@example.com',
        status: 'stopped_replied',
        currentStep: 1,
        steps: [{ order: 1, finalStatus: 'delivered', events: ['delivered'] }],
      },
      {
        email: 'unsub@example.com',
        status: 'stopped_unsubscribed',
        currentStep: 2,
        steps: [
          { order: 1, finalStatus: 'delivered', events: ['delivered'] },
          { order: 2, finalStatus: 'bounced', events: ['bounce_hard'] },
        ],
      },
      {
        email: 'waiting@example.com',
        status: 'active',
        currentStep: 1,
        steps: [{ order: 1, finalStatus: 'delivered', events: ['delivered'] }],
      },
      {
        email: 'prestop@example.com',
        status: 'stopped_manual',
        currentStep: 0,
        steps: [],
      },
    ];

    for (let i = 0; i < recentSpecs.length; i += 1) {
      const spec = recentSpecs[i]!;
      const cpId = await seedContactPoint(orgA.orgId, spec.email);
      const enrId = await seedEnrollment({
        orgId: orgA.orgId,
        sequenceId: orgA.seq.id,
        contactPointId: cpId,
        status: spec.status,
        currentStep: spec.currentStep,
        enrolledAt: daysAgo(4),
      });
      for (const st of spec.steps) {
        await seedSequenceMail({
          orgId: orgA.orgId,
          enrollmentId: enrId,
          email: spec.email,
          stepOrder: st.order,
          finalStatus: st.finalStatus,
          createdAt: daysAgo(4 - (st.order - 1)),
          events: st.events,
        });
      }
    }

    // Viewer can read funnel (ALL_ROLES). Default 30d excludes the 45-day-old enrollment -> 6 enrollments.
    const funnel30d = await orgA.query<EmailSequenceFunnel>(
      'email.sequence.funnel',
      { sequenceId: orgA.seq.id, dateRange: '30d', statusFilter: 'all', language: 'vi' },
      orgA.viewer,
    );
    expect(funnel30d.truncated).toBe(false);
    expect(funnel30d.trackingCapabilities).toEqual({
      openTrackingSupported: false,
      clickTrackingSupported: false,
    });
    expect(funnel30d.kpis).toMatchObject({
      enrolled: 6,
      active: 1,
      completed: 2,
      replied: 1,
      unsubscribed: 1,
      manualStopped: 1,
      negativeExits: 2,
      preStep1Stopped: 1,
      totalSent: 10,
      delivered: 9,
      bounced: 1,
      hardBounced: 1,
    });
    expect(funnel30d.steps).toHaveLength(3);
    expect(funnel30d.steps[0]).toMatchObject({
      stepOrder: 1,
      reached: 5,
      sent: 5,
      delivered: 5,
      replied: 1,
      negativeExits: 0,
    });
    expect(funnel30d.steps[1]).toMatchObject({
      stepOrder: 2,
      reached: 3,
      waiting: 1,
      sent: 3,
      delivered: 2,
      bounced: 1,
      hardBounced: 1,
      unsubscribed: 1,
      negativeExits: 1,
      conversionFromPrevPct: 60,
      dropoffFromPrevPct: 40,
    });
    expect(funnel30d.steps[2]).toMatchObject({
      stepOrder: 3,
      reached: 2,
      sent: 2,
      delivered: 2,
    });

    // All-time includes the 45-day-old enrollment with stripped payload (payload = NULL):
    // ROW_NUMBER() fallback must attribute its 3 messages to step 1, step 2, and step 3!
    const funnelAll = await orgA.query<EmailSequenceFunnel>('email.sequence.funnel', {
      sequenceId: orgA.seq.id,
      dateRange: 'all',
      statusFilter: 'all',
      language: 'en',
    });
    expect(funnelAll.kpis.enrolled).toBe(7);
    expect(funnelAll.kpis.completed).toBe(3);
    expect(funnelAll.kpis.totalSent).toBe(13);
    expect(funnelAll.kpis.delivered).toBe(12);
    expect(funnelAll.steps[0]!.sent).toBe(6);
    expect(funnelAll.steps[0]!.delivered).toBe(6);
    expect(funnelAll.steps[1]!.sent).toBe(4);
    expect(funnelAll.steps[1]!.delivered).toBe(3);
    expect(funnelAll.steps[2]!.sent).toBe(3);
    expect(funnelAll.steps[2]!.delivered).toBe(3);

    // Status filter 'stopped' matches stopped_replied + stopped_unsubscribed + stopped_manual = 3.
    const funnelStopped = await orgA.query<EmailSequenceFunnel>('email.sequence.funnel', {
      sequenceId: orgA.seq.id,
      dateRange: '30d',
      statusFilter: 'stopped',
      language: 'vi',
    });
    expect(funnelStopped.kpis.enrolled).toBe(3);
    expect(funnelStopped.kpis.replied).toBe(1);
    expect(funnelStopped.kpis.negativeExits).toBe(2);

    // Cross-org isolation: orgB receives 404 SEQUENCE_NOT_FOUND for orgA's sequenceId.
    await expect(
      orgB.query('email.sequence.funnel', { sequenceId: orgA.seq.id }),
    ).rejects.toMatchObject({ code: 'SEQUENCE_NOT_FOUND', status: 404 });

    // Unknown sequenceId returns 404 SEQUENCE_NOT_FOUND.
    await expect(
      orgA.query('email.sequence.funnel', { sequenceId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'SEQUENCE_NOT_FOUND', status: 404 });
  });
});
