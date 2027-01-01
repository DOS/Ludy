// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for multi-step drip email automation sequences (#8770):
//   - Create 3-step sequence (draft) -> submit (pending_approval) -> R2 human approval (active)
//   - Editing any step resets approval and moves sequence back to draft until re-approved
//   - Double opt-in confirmation enrolls contact idempotently into active topic_subscribed sequence
//   - Worker sweep (sweepEmailSequences) dispatches due steps with [QC] + RFC 8058 footer and advances/completes
//   - Auto-stop on unsubscribe, suppression, org marketing guard pause, inbound reply (stop_on_reply), and manual stop
//   - org_purge cleanly deletes sequence_enrollment, sequence_step, and sequence
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamDayBounds, vietnamToday, type EmailSequenceDetail, type EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { emailSequenceMailTemplate } from '../src/email-sequence-mail.ts';
import { sweepEmailSequences } from '../src/email-sequences.ts';
import { emailSignupConfirmCommit, emailSignupFormSubmit } from '../src/email-signup.ts';
import { emailUnsubscribeApply } from '../src/email-unsubscribe.ts';
import { parseUnsubscribeKeyRing, signUnsubscribeToken } from '../src/email-unsubscribe-tokens.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Email multi-step drip automation sequences (#8770)', () => {
  const dbName = `ludy_test_email_seq_8770_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `owner-seq-${suffix}@test.example`,
      name: 'Chủ Doanh Nghiệp',
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-seq-${suffix}@test.example`,
      name: 'Nhân viên Marketing',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Drip ${suffix}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]),
    );

    const exec = <T>(command: string, input: unknown, uid = owner) =>
      rt.execute<T>(command, input, { actor: asUser(uid), orgId });
    const query = <T>(name: string, input: unknown = {}, uid = owner) =>
      rt.query<T>(name, input, { actor: asUser(uid), orgId });

    // Add & verify sender domain for marketing sends.
    const domainName = `drip-${suffix}.example.vn`;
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
      preferenceText: 'Nhận bản tin và hướng dẫn từ công ty',
      isDefault: true,
    });

    return { orgId, owner, member, topic, exec, query };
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
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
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

  it('enforces R2 human approval, resets approval on step edit, enrolls on double opt-in, and dispatches all 3 steps via worker sweep', async () => {
    const org = await makeOrg('flow');

    const created = await org.exec<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Chào mừng 3 bước',
        topicId: org.topic.id,
        triggerKind: 'topic_subscribed',
        stopOnReply: true,
        stopOnUnsubscribe: true,
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: 'Chào mừng bạn mới',
            preheader: 'Ngày 0',
            blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}} từ {{org_name}}' }],
          },
          {
            stepOrder: 2,
            delayHours: 72,
            locale: 'vi',
            subject: 'Hướng dẫn sử dụng',
            preheader: 'Ngày 3',
            blocks: [{ type: 'text', text: '3 mẹo bắt đầu nhanh cùng {{org_name}}' }],
          },
          {
            stepOrder: 3,
            delayHours: 168,
            locale: 'vi',
            subject: 'Ưu đãi dành riêng cho bạn',
            preheader: 'Ngày 7',
            blocks: [{ type: 'text', text: 'Cần hỗ trợ thêm hãy trả lời email này.' }],
          },
        ],
      },
      org.member,
    );
    expect(created.status).toBe('draft');
    expect(created.steps).toHaveLength(3);

    const submitted = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id }, org.member);
    expect(submitted.status).toBe('pending_approval');

    // Member cannot approve R2.
    await expect(
      org.exec(
        'email.sequence.decide',
        { id: created.id, decision: 'approve', expectedContentHash: submitted.currentContentHash },
        org.member,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Stale expectedContentHash fails 409.
    await expect(
      org.exec(
        'email.sequence.decide',
        { id: created.id, decision: 'approve', expectedContentHash: '0'.repeat(64) },
        org.owner,
      ),
    ).rejects.toMatchObject({ code: 'SEQUENCE_CONTENT_CHANGED', status: 409 });

    // Owner approves R2 -> active.
    const activated = await org.exec<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: created.id, decision: 'approve', expectedContentHash: submitted.currentContentHash },
      org.owner,
    );
    expect(activated.status).toBe('active');
    expect(activated.approvedContentHash).toBe(activated.currentContentHash);

    // Member cannot edit an active sequence (owner/admin only).
    const editedSteps = activated.steps.map((s) => ({
      stepOrder: s.stepOrder,
      delayHours: s.delayHours,
      locale: s.locale,
      subject: s.stepOrder === 2 ? 'Hướng dẫn sử dụng (bản mới)' : s.subject,
      preheader: s.preheader,
      blocks: s.blocks,
    }));
    await expect(
      org.exec('email.sequence.update', { id: created.id, steps: editedSteps }, org.member),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner editing a step invalidates prior approval and resets back to draft.
    const edited = await org.exec<EmailSequenceDetail>(
      'email.sequence.update',
      { id: created.id, steps: editedSteps },
      org.owner,
    );
    expect(edited.status).toBe('draft');
    expect(edited.approvedContentHash).toBeNull();

    // Re-submit and re-approve so sequence is active again.
    const resubmitted = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id }, org.member);
    const reactivated = await org.exec<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: created.id, decision: 'approve', expectedContentHash: resubmitted.currentContentHash },
      org.owner,
    );
    expect(reactivated.status).toBe('active');

    // Double opt-in signup form submission + confirmation auto-enrolls contact.
    const slug = `drip-form-${randomUUID().slice(0, 8)}`;
    await org.exec('email.signup_form.create', {
      slug,
      title: 'Đăng ký nhận chuỗi chào mừng',
      topicId: org.topic.id,
      consentText: 'Tôi đồng ý nhận email',
      doubleOptIn: true,
      enabled: true,
    });

    let confirmToken = '';
    const submitRes = await emailSignupFormSubmit(rt, {
      slug,
      email: 'khach-drip@example.com',
      name: 'Nguyễn Văn Drip',
      metaSha256: 'a'.repeat(64),
      publicUrl: 'https://ludy.test',
      mailer: {
        name: 'test_mail',
        enabled: true,
        sendRetrySafety: 'safe',
        send: async (msg) => {
          const m = /\/-\/f\/confirm\/([A-Za-z0-9_-]+)/.exec(msg.text);
          if (m?.[1]) confirmToken = m[1];
          return { status: 'accepted', providerMessageId: randomUUID() };
        },
      },
    });
    expect(submitRes).not.toBeNull();
    expect(submitRes!.status).toBe('pending_confirmation');
    expect(confirmToken).toBeTruthy();

    // Confirmed strictly via ludy_app runtime (no worker / enter_system_context).
    const confirmed = await emailSignupConfirmCommit(rt, confirmToken);
    expect(confirmed?.confirmed).toBe(true);

    // Enrollment exists and is due immediately (Step 1 delayHours = 0).
    const detailAfterEnroll = await org.query<EmailSequenceDetail>('email.sequence.get', { id: created.id });
    expect(detailAfterEnroll.counts.active).toBe(1);
    expect(detailAfterEnroll.enrollments).toHaveLength(1);
    const enrollmentId = detailAfterEnroll.enrollments[0]!.id;

    // Step 1 worker sweep dispatches mail and advances cursor to step 1, next_send_at ~ +72h.
    const processed1 = await sweepEmailSequences(workerDb, worker);
    expect(processed1).toBeGreaterThanOrEqual(1);

    const mails1 = await admin((c) =>
      c.query<{ id: string; subject: string; payload: Record<string, unknown> }>(
        `SELECT id, subject, payload FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.sequence' AND source_id = $2
          ORDER BY created_at ASC`,
        [org.orgId, enrollmentId],
      ),
    );
    expect(mails1.rows).toHaveLength(1);
    expect(mails1.rows[0]!.subject).toBe('[QC] Chào mừng bạn mới');

    // Render template via emailSequenceMailTemplate and verify [QC] + RFC 8058 unsubscribe footer.
    const rendered = await emailSequenceMailTemplate.render({
      orgId: org.orgId,
      messageId: mails1.rows[0]!.id,
      sourceId: enrollmentId,
      subject: mails1.rows[0]!.subject,
      payload: mails1.rows[0]!.payload,
      brand: 'Ludy',
      publicUrl: 'https://ludy.test',
      apiPublicUrl: 'https://api.ludy.test',
      inboundAddress: null,
      conversationAddress: null,
      unsubscribeUrl: 'https://ludy.test/-/u/sample-token',
      execute: <T>(cmd: string, input: unknown) =>
        worker.execute<T>(cmd, input, { actor: { type: 'system', component: 'email.sequence' }, orgId: org.orgId }),
      query: <T>(name: string, input: unknown) =>
        worker.query<T>(name, input, { actor: { type: 'system', component: 'email.sequence' }, orgId: org.orgId }),
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.subject).toContain('[QC]');
    expect(rendered!.html).toContain('https://ludy.test/-/u/sample-token');

    // Fast-forward next_send_at for Step 2 and Step 3 -> completes cleanly.
    for (const expectedStep of [2, 3]) {
      await admin((c) =>
        c.query(`UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
          org.orgId,
          enrollmentId,
        ]),
      );
      await sweepEmailSequences(workerDb, worker);
      const after = await org.query<EmailSequenceDetail>('email.sequence.get', { id: created.id });
      expect(after.enrollments[0]!.currentStep).toBe(expectedStep);
    }

    const doneDetail = await org.query<EmailSequenceDetail>('email.sequence.get', { id: created.id });
    expect(doneDetail.counts.completed).toBe(1);
    expect(doneDetail.counts.active).toBe(0);
    expect(doneDetail.enrollments[0]!.status).toBe('completed');
  });

  it('auto-stops enrollments on unsubscribe, suppression, reply (stop_on_reply), and org marketing guard pause', async () => {
    const org = await makeOrg('stops');

    const seq = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chuỗi kiểm tra tự dừng',
      topicId: org.topic.id,
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung 1' }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Nội dung 2' }] },
      ],
    });
    const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });
    await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: seq.id,
      decision: 'approve',
      expectedContentHash: sub.currentContentHash,
    });

    // Helper to create a subscribed contact (which auto-enrolls in active sequence).
    const enrollEmail = async (email: string, name: string) => {
      const contact = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
        email,
        name,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      const enr = await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
          [org.orgId, seq.id, contact.id],
        ),
      );
      return { contactId: contact.id, partyId: contact.partyId, enrollmentId: enr.rows[0]!.id };
    };

    // 1. Unsubscribe stops enrollment.
    const u = await enrollEmail('stop-unsub@example.com', 'Khách Hủy');
    await org.exec('email.subscription.change', {
      contactPointId: u.contactId,
      topicId: org.topic.id,
      action: 'opt_out',
      basis: 'in_person',
      source: 'front_desk',
    });
    const uStatus = await admin((c) =>
      c.query<{ status: string }>(`SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`, [org.orgId, u.enrollmentId]),
    );
    expect(uStatus.rows[0]!.status).toBe('stopped_unsubscribed');

    // 2. Suppression stops enrollment on worker tick.
    const sup = await enrollEmail('stop-sup@example.com', 'Khách Chặn');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash('stop-sup@example.com'), 'marketing', 'hard_bounce')`,
        [org.orgId],
      ),
    );
    await admin((c) =>
      c.query(`UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`, [
        org.orgId,
        sup.enrollmentId,
      ]),
    );
    await sweepEmailSequences(workerDb, worker);
    const supStatus = await admin((c) =>
      c.query<{ status: string }>(`SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`, [org.orgId, sup.enrollmentId]),
    );
    expect(supStatus.rows[0]!.status).toBe('stopped_suppressed');

    // 3. Inbound conversation reply since enrolled_at stops enrollment (stop_on_reply = true).
    const rep = await enrollEmail('stop-reply@example.com', 'Khách Trả Lời');
    await admin(async (c) => {
      const conn = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, 'email', $2, 'Hộp thư', 'active', $3) RETURNING id`,
        [org.orgId, `acct-${randomUUID().slice(0, 8)}`, org.owner],
      );
      const conv = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, party_id)
         VALUES ($1, $2, 'email', $3, $4) RETURNING id`,
        [org.orgId, conn.rows[0]!.id, `thread-${randomUUID().slice(0, 8)}`, rep.partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted)
         VALUES ($1, $2, $3, 'email', 1, 'in', now() + interval '1 second', 'contact', 'Cảm ơn, tôi muốn đặt hàng!', true)`,
        [org.orgId, conv.rows[0]!.id, conn.rows[0]!.id],
      );
      await c.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, rep.enrollmentId],
      );
    });
    await sweepEmailSequences(workerDb, worker);
    const repStatus = await admin((c) =>
      c.query<{ status: string }>(`SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`, [org.orgId, rep.enrollmentId]),
    );
    expect(repStatus.rows[0]!.status).toBe('stopped_replied');

    // 4. Marketing guard pause keeps enrollment active and defers next_send_at instead of dropping it (#13305).
    const beforeGuardPauseMs = Date.now();
    const grd = await enrollEmail('stop-guard@example.com', 'Khách Guard');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
         VALUES ($1, now(), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
        [org.orgId],
      );
      await c.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, grd.enrollmentId],
      );
    });
    await sweepEmailSequences(workerDb, worker);
    const grdStatus = await admin((c) =>
      c.query<{ status: string; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT status, next_send_at, stopped_at FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`,
        [org.orgId, grd.enrollmentId],
      ),
    );
    expect(grdStatus.rows[0]!.status).toBe('active');
    expect(grdStatus.rows[0]!.stopped_at).toBeNull();
    expect(grdStatus.rows[0]!.next_send_at).not.toBeNull();
    expect(grdStatus.rows[0]!.next_send_at!.getTime()).toBeGreaterThanOrEqual(beforeGuardPauseMs + 6 * 60 * 60_000 + 60_000);
    const grdMails = await admin((c) =>
      c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.sequence' AND source_id = $2`,
        [org.orgId, grd.enrollmentId],
      ),
    );
    expect(Number(grdMails.rows[0]!.cnt)).toBe(0);

    // 5. Pause & resume sequence + manual enrollment stop.
    const pausedSeq = await org.exec<EmailSequenceDetail>('email.sequence.pause', { id: seq.id });
    expect(pausedSeq.status).toBe('paused');
    const resumedSeq = await org.exec<EmailSequenceDetail>('email.sequence.resume', { id: seq.id });
    expect(resumedSeq.status).toBe('active');

    const man = await enrollEmail('stop-manual@example.com', 'Khách Thủ Công');
    const stoppedMan = await org.exec<{ status: string }>('email.sequence.stop_enrollment', { enrollmentId: man.enrollmentId });
    expect(stoppedMan.status).toBe('stopped_manual');

    // 6. Single opt-in public signup enrolls via ludy_app (no worker) and public RFC 8058 unsubscribe_apply
    // immediately flips the active enrollment to stopped_unsubscribed without waiting for a worker sweep.
    await admin((c) =>
      c.query(`UPDATE ludy_email.marketing_setting SET guard_paused_at = NULL, guard_pause_reason = NULL WHERE org_id = $1`, [org.orgId]),
    );
    const singleSlug = `drip-single-${randomUUID().slice(0, 8)}`;
    await org.exec('email.signup_form.create', {
      slug: singleSlug,
      title: 'Đăng ký nhanh',
      topicId: org.topic.id,
      consentText: 'Tôi đồng ý nhận email',
      doubleOptIn: false,
      enabled: true,
    });
    const singleRes = await emailSignupFormSubmit(rt, {
      slug: singleSlug,
      email: 'public-unsub@example.com',
      name: 'Khách Public',
      metaSha256: 'b'.repeat(64),
      publicUrl: 'https://ludy.test',
    });
    expect(singleRes).not.toBeNull();
    expect(singleRes!.doubleOptIn).toBe(false);

    const publicEnr = await admin((c) =>
      c.query<{ id: string; contact_point_id: string; status: string }>(
        `SELECT e.id, e.contact_point_id, e.status
           FROM ludy_email.sequence_enrollment e
           JOIN ludy_kernel.contact_point cp ON cp.org_id = e.org_id AND cp.id = e.contact_point_id
          WHERE e.org_id = $1 AND e.sequence_id = $2 AND cp.value_norm = 'public-unsub@example.com'`,
        [org.orgId, seq.id],
      ),
    );
    expect(publicEnr.rows).toHaveLength(1);
    expect(publicEnr.rows[0]!.status).toBe('active');
    const pubEnrollmentId = publicEnr.rows[0]!.id;
    const pubContactPointId = publicEnr.rows[0]!.contact_point_id;

    // Dispatch Step 1 so a real marketing mail_message exists for RFC 8058 token verification.
    await sweepEmailSequences(workerDb, worker);
    const pubMail = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.sequence' AND source_id = $2
          ORDER BY created_at DESC LIMIT 1`,
        [org.orgId, pubEnrollmentId],
      ),
    );
    expect(pubMail.rows).toHaveLength(1);

    const keyRing = parseUnsubscribeKeyRing({
      PUBLIC_URL: 'https://ludy.test',
      EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('hex'),
      EMAIL_UNSUBSCRIBE_KEY_FILE: undefined,
      EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: undefined,
    });
    const unsubToken = signUnsubscribeToken(
      { orgId: org.orgId, contactPointId: pubContactPointId, topicId: org.topic.id, mailId: pubMail.rows[0]!.id },
      keyRing,
    );
    expect(unsubToken).toBeTruthy();

    const unsubResult = await emailUnsubscribeApply(rt, {
      rawToken: unsubToken!,
      keyRing,
      action: 'one_click',
    });
    expect(unsubResult).not.toBeNull();
    expect(unsubResult!.action).toBe('one_click');

    // Immediately stopped_unsubscribed via DB trigger (no worker sweep needed).
    const afterPubUnsub = await admin((c) =>
      c.query<{ status: string; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT status, next_send_at, stopped_at FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`,
        [org.orgId, pubEnrollmentId],
      ),
    );
    expect(afterPubUnsub.rows[0]!.status).toBe('stopped_unsubscribed');
    expect(afterPubUnsub.rows[0]!.next_send_at).toBeNull();
    expect(afterPubUnsub.rows[0]!.stopped_at).not.toBeNull();
  });

  it('keeps guard-paused enrollments active, sends next step once after resume without repeats, and still blocks unsubscribed/replied/suppressed contacts (#13305)', async () => {
    const org = await makeOrg('guard-resume');

    const seq = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chuỗi khôi phục sau guard pause',
      topicId: org.topic.id,
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung bước 1' }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Nội dung bước 2' }] },
        { stepOrder: 3, delayHours: 48, locale: 'vi', subject: 'Bước 3', blocks: [{ type: 'text', text: 'Nội dung bước 3' }] },
      ],
    });
    const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });
    await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: seq.id,
      decision: 'approve',
      expectedContentHash: sub.currentContentHash,
    });

    const enrollEmail = async (email: string, name: string) => {
      const contact = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
        email,
        name,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      const enr = await admin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
          [org.orgId, seq.id, contact.id],
        ),
      );
      return { contactId: contact.id, partyId: contact.partyId, enrollmentId: enr.rows[0]!.id };
    };

    // Advance Contact A through Step 1 before the guard pauses.
    const contactA = await enrollEmail('resume-ok@example.com', 'Khách Tiếp Tục');
    await sweepEmailSequences(workerDb, worker);

    const aAfterStep1 = await admin(async (c) => {
      const enr = await c.query<{ status: string; current_step: number }>(
        `SELECT status, current_step FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`,
        [org.orgId, contactA.enrollmentId],
      );
      const mails = await c.query<{ step_order: string }>(
        `SELECT payload->>'stepOrder' AS step_order FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.sequence' AND source_id = $2 ORDER BY created_at ASC`,
        [org.orgId, contactA.enrollmentId],
      );
      return { enr: enr.rows[0]!, steps: mails.rows.map((r) => r.step_order) };
    });
    expect(aAfterStep1.enr).toEqual({ status: 'active', current_step: 1 });
    expect(aAfterStep1.steps).toEqual(['1']);

    // Pause marketing guard, enroll 4 more contacts, and make all 5 due (A for Step 2, others for Step 1).
    const beforePauseMs = Date.now();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
         VALUES ($1, now(), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
        [org.orgId],
      ),
    );
    const contactUnsub = await enrollEmail('pause-unsub@example.com', 'Khách Hủy Trong Pause');
    const contactReply = await enrollEmail('pause-reply@example.com', 'Khách Trả Lời Trong Pause');
    const contactSup = await enrollEmail('pause-sup@example.com', 'Khách Chặn Trong Pause');
    const contactFresh = await enrollEmail('pause-fresh@example.com', 'Khách Mới Trong Pause');

    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = now() - interval '1 minute'
          WHERE org_id = $1 AND sequence_id = $2 AND status = 'active'`,
        [org.orgId, seq.id],
      ),
    );

    // Sweep while guard is paused: first enrollment defers itself and bulk-defers all siblings in one tick.
    const processedDuringPause = await sweepEmailSequences(workerDb, worker);
    const afterPauseMs = Date.now();
    expect(processedDuringPause).toBe(1);

    const duringPause = await admin((c) =>
      c.query<{ id: string; status: string; current_step: number; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT id, status, current_step, next_send_at, stopped_at
           FROM ludy_email.sequence_enrollment
          WHERE org_id = $1 AND sequence_id = $2`,
        [org.orgId, seq.id],
      ),
    );
    expect(duringPause.rows).toHaveLength(5);
    for (const row of duringPause.rows) {
      expect(row.status).toBe('active');
      expect(row.stopped_at).toBeNull();
      expect(row.next_send_at).not.toBeNull();
      expect(row.next_send_at!.getTime()).toBeGreaterThanOrEqual(beforePauseMs + 6 * 60 * 60_000 + 60_000);
      expect(row.next_send_at!.getTime()).toBeLessThanOrEqual(afterPauseMs + 6 * 60 * 60_000 + 10 * 60_000);
      expect(row.current_step).toBe(row.id === contactA.enrollmentId ? 1 : 0);
    }

    // While paused: contactUnsub opts out, contactReply sends an inbound reply, contactSup gets suppressed.
    await org.exec('email.subscription.change', {
      contactPointId: contactUnsub.contactId,
      topicId: org.topic.id,
      action: 'opt_out',
      basis: 'in_person',
      source: 'front_desk',
    });
    await admin(async (c) => {
      const conn = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, 'email', $2, 'Hộp thư', 'active', $3) RETURNING id`,
        [org.orgId, `acct-${randomUUID().slice(0, 8)}`, org.owner],
      );
      const conv = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, party_id)
         VALUES ($1, $2, 'email', $3, $4) RETURNING id`,
        [org.orgId, conn.rows[0]!.id, `thread-${randomUUID().slice(0, 8)}`, contactReply.partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message
           (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted)
         VALUES ($1, $2, $3, 'email', 1, 'in', now() + interval '1 second', 'contact', 'Xin dừng chuỗi email này', true)`,
        [org.orgId, conv.rows[0]!.id, conn.rows[0]!.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash('pause-sup@example.com'), 'marketing', 'hard_bounce')`,
        [org.orgId],
      );
    });

    // Owner resumes the marketing guard, clock advances past deferred next_send_at, worker sweeps.
    await org.exec('email.guard.resume', { reason: 'Đã dọn danh sách và kiểm tra tỷ lệ trả lại' });
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = now() - interval '1 minute'
          WHERE org_id = $1 AND sequence_id = $2 AND status = 'active'`,
        [org.orgId, seq.id],
      ),
    );
    await sweepEmailSequences(workerDb, worker);

    const afterResume = await admin(async (c) => {
      const enrs = await c.query<{ id: string; status: string; current_step: number }>(
        `SELECT id, status, current_step
           FROM ludy_email.sequence_enrollment
          WHERE org_id = $1 AND sequence_id = $2`,
        [org.orgId, seq.id],
      );
      const mails = await c.query<{ source_id: string; step_order: string }>(
        `SELECT source_id, payload->>'stepOrder' AS step_order
           FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND source = 'email.sequence'
          ORDER BY created_at ASC`,
        [org.orgId],
      );
      return { enrs: enrs.rows, mails: mails.rows };
    });

    const byId = new Map(afterResume.enrs.map((r) => [r.id, r]));
    // Contact A sent Step 2 once and advanced current_step 1 -> 2 with no repeated Step 1.
    expect(byId.get(contactA.enrollmentId)).toEqual({ id: contactA.enrollmentId, status: 'active', current_step: 2 });
    expect(afterResume.mails.filter((m) => m.source_id === contactA.enrollmentId).map((m) => m.step_order)).toEqual(['1', '2']);
    // Contact Fresh sent Step 1 once.
    expect(byId.get(contactFresh.enrollmentId)).toEqual({ id: contactFresh.enrollmentId, status: 'active', current_step: 1 });
    expect(afterResume.mails.filter((m) => m.source_id === contactFresh.enrollmentId).map((m) => m.step_order)).toEqual(['1']);
    // Unsubscribed, replied, and suppressed contacts received nothing after resume.
    expect(byId.get(contactUnsub.enrollmentId)!.status).toBe('stopped_unsubscribed');
    expect(afterResume.mails.filter((m) => m.source_id === contactUnsub.enrollmentId)).toHaveLength(0);
    expect(byId.get(contactReply.enrollmentId)!.status).toBe('stopped_replied');
    expect(afterResume.mails.filter((m) => m.source_id === contactReply.enrollmentId)).toHaveLength(0);
    expect(byId.get(contactSup.enrollmentId)!.status).toBe('stopped_suppressed');
    expect(afterResume.mails.filter((m) => m.source_id === contactSup.enrollmentId)).toHaveLength(0);

    // Pause sequence so remaining active enrollments do not interfere with later tests in this shared DB.
    await org.exec('email.sequence.pause', { id: seq.id });
  });

  it('defers sequence enrollments to the next Vietnam day on daily and monthly caps instead of retrying hourly (#13305)', async () => {
    const org = await makeOrg('cap-defer');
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
        [org.orgId, todayVn],
      ),
    );

    const seq = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chuỗi kiểm tra hạn mức ngày/tháng',
      topicId: org.topic.id,
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1 hạn mức', blocks: [{ type: 'text', text: 'Nội dung 1' }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2 hạn mức', blocks: [{ type: 'text', text: 'Nội dung 2' }] },
      ],
    });
    const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: seq.id });
    await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: seq.id,
      decision: 'approve',
      expectedContentHash: sub.currentContentHash,
    });

    for (let i = 1; i <= 3; i += 1) {
      await org.exec('email.contact.create', {
        email: `seq-cap-${i}@example.test`,
        name: `Khách Cap ${i}`,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
    }

    // First sweep: 1 email queued, remaining 2 deferred past current Vietnam day end (with 1..10 min jitter).
    await sweepEmailSequences(workerDb, worker);
    const afterDailyVnEnd = vietnamDayBounds(vietnamToday(new Date())).end;

    const afterDaily = await admin(async (c) => {
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.sequence'`,
        [org.orgId],
      );
      const enrs = await c.query<{ id: string; status: string; current_step: number; next_send_at: Date | null }>(
        `SELECT id, status, current_step, next_send_at
           FROM ludy_email.sequence_enrollment
          WHERE org_id = $1 AND sequence_id = $2
          ORDER BY id ASC`,
        [org.orgId, seq.id],
      );
      return { mails: Number(mails.rows[0]!.cnt), enrs: enrs.rows };
    });

    expect(afterDaily.mails).toBe(1);
    const sentOnce = afterDaily.enrs.filter((e) => e.current_step === 1);
    const deferredDaily = afterDaily.enrs.filter((e) => e.current_step === 0);
    expect(sentOnce).toHaveLength(1);
    expect(deferredDaily).toHaveLength(2);
    for (const row of deferredDaily) {
      expect(row.status).toBe('active');
      expect(row.next_send_at).not.toBeNull();
      const nextMs = row.next_send_at!.getTime();
      expect(nextMs).toBeGreaterThanOrEqual(nextVnDayStart.getTime() + 60_000);
      expect(nextMs).toBeLessThanOrEqual(afterDailyVnEnd.getTime() + 10 * 60_000);
    }

    // Re-trigger both deferred enrollments while still at daily cap: bulk-defer processes only 1 command in the tick.
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = now() - interval '1 minute'
          WHERE org_id = $1 AND sequence_id = $2 AND current_step = 0`,
        [org.orgId, seq.id],
      ),
    );
    const dailyRetryProcessed = await sweepEmailSequences(workerDb, worker);
    expect(dailyRetryProcessed).toBe(1);

    // Raise daily cap above 1 and cap monthly sends at 1 -> hits monthly_cap and still defers to next Vietnam day.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_email.marketing_setting
            SET warmup_daily_cap = 10, max_daily_cap = 10, monthly_send_cap = 1
          WHERE org_id = $1`,
        [org.orgId],
      );
      await c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = now() - interval '1 minute'
          WHERE org_id = $1 AND sequence_id = $2 AND current_step = 0`,
        [org.orgId, seq.id],
      );
    });
    const monthlyProcessed = await sweepEmailSequences(workerDb, worker);
    const afterMonthlyVnEnd = vietnamDayBounds(vietnamToday(new Date())).end;
    expect(monthlyProcessed).toBe(1);

    const afterMonthly = await admin(async (c) => {
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.sequence'`,
        [org.orgId],
      );
      const enrs = await c.query<{ id: string; next_send_at: Date | null }>(
        `SELECT id, next_send_at
           FROM ludy_email.sequence_enrollment
          WHERE org_id = $1 AND sequence_id = $2 AND current_step = 0`,
        [org.orgId, seq.id],
      );
      const audits = await c.query<{ defer_code: string | null }>(
        `SELECT detail->>'deferCode' AS defer_code
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'email.sequence.dispatch_enrollment'
          ORDER BY occurred_at DESC
          LIMIT 1`,
        [org.orgId],
      );
      return { mails: Number(mails.rows[0]!.cnt), enrs: enrs.rows, lastDeferCode: audits.rows[0]?.defer_code ?? null };
    });

    expect(afterMonthly.mails).toBe(1);
    expect(afterMonthly.lastDeferCode).toBe('monthly_cap');
    for (const row of afterMonthly.enrs) {
      expect(row.next_send_at).not.toBeNull();
      const nextMs = row.next_send_at!.getTime();
      expect(nextMs).toBeGreaterThanOrEqual(nextVnDayStart.getTime() + 60_000);
      expect(nextMs).toBeLessThanOrEqual(afterMonthlyVnEnd.getTime() + 10 * 60_000);
    }

    await org.exec('email.sequence.pause', { id: seq.id });
  });

  it('caps per-org due claims so an org with >50 due sequence enrollments cannot starve another org (#13305)', async () => {
    const orgA = await makeOrg('fair-a');
    const orgB = await makeOrg('fair-b');

    const createActiveSeq = async (org: Awaited<ReturnType<typeof makeOrg>>, name: string) => {
      const created = await org.exec<EmailSequenceDetail>('email.sequence.create', {
        name,
        topicId: org.topic.id,
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: 'Thư kiểm tra công bằng',
            blocks: [{ type: 'text', text: 'Nội dung kiểm tra công bằng.' }],
          },
        ],
      });
      const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id });
      await org.exec<EmailSequenceDetail>('email.sequence.decide', {
        id: created.id,
        decision: 'approve',
        expectedContentHash: sub.currentContentHash,
      });
      return created.id;
    };

    const seqA = await createActiveSeq(orgA, 'Noisy Org A Sequence');
    const seqB = await createActiveSeq(orgB, 'Quiet Org B Sequence');

    // Seed 55 due enrollments for Org A with older next_send_at (10 minutes ago).
    const olderDue = new Date(Date.now() - 10 * 60_000);
    for (let i = 1; i <= 55; i += 1) {
      await orgA.exec('email.contact.create', {
        email: `noisy-seq-${i}@example.test`,
        name: `Noisy Seq ${i}`,
        topicIds: [orgA.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
    }
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = $3::timestamptz
          WHERE org_id = $1 AND sequence_id = $2`,
        [orgA.orgId, seqA, olderDue],
      ),
    );

    // Seed 1 due enrollment for Org B with a newer next_send_at (1 minute ago).
    const contactB = await orgB.exec<{ id: string }>('email.contact.create', {
      email: 'quiet-seq-b@example.test',
      name: 'Khách B',
      topicIds: [orgB.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const enrBRes = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
        [orgB.orgId, seqB, contactB.id],
      ),
    );
    const enrBId = enrBRes.rows[0]!.id;
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment
            SET next_send_at = now() - interval '1 minute'
          WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, enrBId],
      ),
    );

    // Non-worker role (ludy_app) cannot execute the 2-arg claim helper either.
    await expect(
      appPool.query('SELECT * FROM ludy_email.sequence_enrollments_due_claim(50, 10)'),
    ).rejects.toThrow(/permission denied/i);

    // Worker claim caps Org A at 10 rows and includes Org B's enrollment despite Org A having 55 older rows.
    const claimedTwoArg = await workerPool.query<{ org_id: string; enrollment_id: string }>(
      'SELECT org_id, enrollment_id FROM ludy_email.sequence_enrollments_due_claim(50, 10)',
    );
    expect(claimedTwoArg.rows.filter((r) => r.org_id === orgA.orgId)).toHaveLength(10);
    expect(claimedTwoArg.rows.some((r) => r.enrollment_id === enrBId)).toBe(true);

    // 1-arg wrapper applies the same default per-org cap (10).
    const claimedOneArg = await workerPool.query<{ org_id: string; enrollment_id: string }>(
      'SELECT org_id, enrollment_id FROM ludy_email.sequence_enrollments_due_claim(50)',
    );
    expect(claimedOneArg.rows.filter((r) => r.org_id === orgA.orgId)).toHaveLength(10);
    expect(claimedOneArg.rows.some((r) => r.enrollment_id === enrBId)).toBe(true);

    // One sweepEmailSequences tick completes Org B's enrollment without starvation.
    await sweepEmailSequences(workerDb, worker);

    const orgBResult = await admin(async (c) => {
      const enr = await c.query<{ status: string }>(
        `SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`,
        [orgB.orgId, enrBId],
      );
      const mails = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.sequence'`,
        [orgB.orgId],
      );
      return { status: enr.rows[0]?.status, mails: Number(mails.rows[0]!.cnt) };
    });
    expect(orgBResult).toEqual({ status: 'completed', mails: 1 });

    // Clean up remaining Org A sequence so later tests in this shared DB do not sweep it.
    await orgA.exec('email.sequence.pause', { id: seqA });
  });

  it('recovers only recent non-superseded paused enrollments safely in migration and on email.guard.resume (#13305)', async () => {
    const orgResumed = await makeOrg('recover-resumed');
    const orgStillPaused = await makeOrg('recover-paused');

    const createTwoStepSeq = async (org: Awaited<ReturnType<typeof makeOrg>>, name: string) => {
      const created = await org.exec<EmailSequenceDetail>('email.sequence.create', {
        name,
        topicId: org.topic.id,
        steps: [
          { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung 1' }] },
          { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Nội dung 2' }] },
        ],
      });
      const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id });
      await org.exec<EmailSequenceDetail>('email.sequence.decide', {
        id: created.id,
        decision: 'approve',
        expectedContentHash: sub.currentContentHash,
      });
      return created.id;
    };

    const seqId = await createTwoStepSeq(orgResumed, 'Chuỗi khôi phục migration');
    const pausedGuardSeqId = await createTwoStepSeq(orgStillPaused, 'Chuỗi còn guard pause');

    const makeContact = async (org: Awaited<ReturnType<typeof makeOrg>>, email: string, name: string) => {
      const contact = await org.exec<{ id: string }>('email.contact.create', {
        email,
        name,
        topicIds: [org.topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      });
      // Remove the auto-enrolled row so each case seeds its exact pre-migration state cleanly.
      await admin((c) =>
        c.query(
          `DELETE FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
          [org.orgId, contact.id],
        ),
      );
      return contact.id;
    };

    const cpRecent = await makeContact(orgResumed, 'rec-recent@example.test', 'Recent Paused');
    const cpStale = await makeContact(orgResumed, 'rec-stale@example.test', 'Stale Paused');
    const cpSupCompleted = await makeContact(orgResumed, 'rec-sup-done@example.test', 'Superseded Completed');
    const cpSupManual = await makeContact(orgResumed, 'rec-sup-manual@example.test', 'Superseded Manual');
    const cpHasActive = await makeContact(orgResumed, 'rec-has-active@example.test', 'Has Active');
    const cpDupPaused = await makeContact(orgResumed, 'rec-dup-paused@example.test', 'Dup Paused');
    const cpStillPaused = await makeContact(orgStillPaused, 'rec-still-paused@example.test', 'Still Paused Guard');

    const ids = {
      recent: randomUUID(),
      stale: randomUUID(),
      supCompletedOld: randomUUID(),
      supCompletedNew: randomUUID(),
      supManualOld: randomUUID(),
      supManualNew: randomUUID(),
      hasActiveOld: randomUUID(),
      hasActiveNew: randomUUID(),
      dupOld: randomUUID(),
      dupNew: randomUUID(),
      stillPaused: randomUUID(),
    };

    await admin(async (c) => {
      // Mark orgStillPaused guard currently paused.
      await c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
         VALUES ($1, now(), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
        [orgStillPaused.orgId],
      );

      // 1. Recent eligible paused row (1 day ago, current_step = 1 -> Step 2 remaining).
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES ($1, $2, $3, $4, 'paused', 1, NULL, now() - interval '2 days', now() - interval '1 day', now() - interval '1 day')`,
        [orgResumed.orgId, ids.recent, seqId, cpRecent],
      );

      // 2. Stale paused row (20 days ago -> outside 14-day window).
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES ($1, $2, $3, $4, 'paused', 0, NULL, now() - interval '21 days', now() - interval '20 days', now() - interval '20 days')`,
        [orgResumed.orgId, ids.stale, seqId, cpStale],
      );

      // 3. Paused row superseded by a newer completed enrollment -> must NOT be reactivated.
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES
           ($1, $2, $4, $5, 'paused', 0, NULL, now() - interval '3 days', now() - interval '2 days', now() - interval '2 days'),
           ($1, $3, $4, $5, 'completed', 2, NULL, now() - interval '1 day', NULL, now() - interval '1 hour')`,
        [orgResumed.orgId, ids.supCompletedOld, ids.supCompletedNew, seqId, cpSupCompleted],
      );

      // 4. Paused row superseded by a newer stopped_manual enrollment -> must NOT be reactivated.
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES
           ($1, $2, $4, $5, 'paused', 0, NULL, now() - interval '3 days', now() - interval '2 days', now() - interval '2 days'),
           ($1, $3, $4, $5, 'stopped_manual', 1, NULL, now() - interval '1 day', now() - interval '1 hour', now() - interval '1 hour')`,
        [orgResumed.orgId, ids.supManualOld, ids.supManualNew, seqId, cpSupManual],
      );

      // 5. Paused row with an existing active enrollment -> must NOT conflict with sequence_enrollment_active_uniq.
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES
           ($1, $2, $4, $5, 'paused', 0, NULL, now() - interval '3 days', now() - interval '2 days', now() - interval '2 days'),
           ($1, $3, $4, $5, 'active', 1, now() + interval '12 hours', now() - interval '1 day', NULL, now() - interval '1 hour')`,
        [orgResumed.orgId, ids.hasActiveOld, ids.hasActiveNew, seqId, cpHasActive],
      );

      // 6. Duplicate recent paused rows -> only the newer one is restored (no unique index violation).
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES
           ($1, $2, $4, $5, 'paused', 0, NULL, now() - interval '4 days', now() - interval '3 days', now() - interval '3 days'),
           ($1, $3, $4, $5, 'paused', 1, NULL, now() - interval '2 days', now() - interval '1 day', now() - interval '1 day')`,
        [orgResumed.orgId, ids.dupOld, ids.dupNew, seqId, cpDupPaused],
      );

      // 7. Recent paused row in an org whose guard is STILL paused -> restored with 6h1m..6h10m spread.
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES ($1, $2, $3, $4, 'paused', 0, NULL, now() - interval '2 days', now() - interval '1 day', now() - interval '1 day')`,
        [orgStillPaused.orgId, ids.stillPaused, pausedGuardSeqId, cpStillPaused],
      );
    });

    // Re-run migration SQL inside an explicit transaction (verifying both idempotency and Part 3 logic).
    const recoveryFile = readdirSync(MIGRATIONS).find((f) =>
      f.endsWith('_ludy_email_sequence_fair_claim_and_pause_recovery.sql'),
    );
    expect(recoveryFile).toBeDefined();
    const migrationSql = readFileSync(join(MIGRATIONS, recoveryFile!), 'utf8');
    const beforeMigrationMs = Date.now();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(migrationSql);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const afterMigrationMs = Date.now();

    const rows = await admin((c) =>
      c.query<{ id: string; status: string; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT id, status, next_send_at, stopped_at
           FROM ludy_email.sequence_enrollment
          WHERE id = ANY($1::uuid[])`,
        [Object.values(ids)],
      ),
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));

    expect(byId.get(ids.recent)!.status).toBe('active');
    expect(byId.get(ids.recent)!.stopped_at).toBeNull();
    expect(byId.get(ids.recent)!.next_send_at!.getTime()).toBeGreaterThanOrEqual(beforeMigrationMs + 60_000 - 1000);
    expect(byId.get(ids.recent)!.next_send_at!.getTime()).toBeLessThanOrEqual(afterMigrationMs + 60 * 60_000 + 1000);

    expect(byId.get(ids.stale)!.status).toBe('paused');
    expect(byId.get(ids.supCompletedOld)!.status).toBe('paused');
    expect(byId.get(ids.supManualOld)!.status).toBe('paused');
    expect(byId.get(ids.hasActiveOld)!.status).toBe('paused');
    expect(byId.get(ids.dupOld)!.status).toBe('paused');
    expect(byId.get(ids.dupNew)!.status).toBe('active');
    expect(byId.get(ids.dupNew)!.stopped_at).toBeNull();

    expect(byId.get(ids.stillPaused)!.status).toBe('active');
    expect(byId.get(ids.stillPaused)!.stopped_at).toBeNull();
    expect(byId.get(ids.stillPaused)!.next_send_at!.getTime()).toBeGreaterThanOrEqual(
      beforeMigrationMs + 6 * 60 * 60_000 + 60_000 - 1000,
    );
    expect(byId.get(ids.stillPaused)!.next_send_at!.getTime()).toBeLessThanOrEqual(
      afterMigrationMs + 6 * 60 * 60_000 + 10 * 60_000 + 1000,
    );

    // Rolling-deploy window: if an old worker paused an enrollment after migration ran while guard was paused,
    // email.guard.resume recovers the recent non-superseded row via Runtime.execute() while skipping stale/superseded rows.
    const cpRolling = await makeContact(orgStillPaused, 'rec-rolling@example.test', 'Rolling Deploy Paused');
    const cpRollingSup = await makeContact(orgStillPaused, 'rec-rolling-sup@example.test', 'Rolling Superseded');
    const rollingId = randomUUID();
    const rollingSupOldId = randomUUID();
    const rollingSupNewId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.sequence_enrollment
           (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
         VALUES
           ($1, $2, $5, $6, 'paused', 0, NULL, now() - interval '1 hour', now() - interval '10 minutes', now() - interval '10 minutes'),
           ($1, $3, $5, $7, 'paused', 0, NULL, now() - interval '2 hours', now() - interval '1 hour', now() - interval '1 hour'),
           ($1, $4, $5, $7, 'stopped_manual', 0, NULL, now() - interval '30 minutes', now() - interval '15 minutes', now() - interval '15 minutes')`,
        [orgStillPaused.orgId, rollingId, rollingSupOldId, rollingSupNewId, pausedGuardSeqId, cpRolling, cpRollingSup],
      );
    });

    const beforeResumeMs = Date.now();
    await orgStillPaused.exec('email.guard.resume', { reason: 'Khôi phục sau khi kiểm tra hệ thống' });
    const afterResumeMs = Date.now();

    const afterGuardResume = await admin((c) =>
      c.query<{ id: string; status: string; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT id, status, next_send_at, stopped_at
           FROM ludy_email.sequence_enrollment
          WHERE id = ANY($1::uuid[])`,
        [[rollingId, rollingSupOldId]],
      ),
    );
    const rollingById = new Map(afterGuardResume.rows.map((r) => [r.id, r]));
    expect(rollingById.get(rollingId)!.status).toBe('active');
    expect(rollingById.get(rollingId)!.stopped_at).toBeNull();
    expect(rollingById.get(rollingId)!.next_send_at!.getTime()).toBeGreaterThanOrEqual(beforeResumeMs + 60_000 - 1000);
    expect(rollingById.get(rollingId)!.next_send_at!.getTime()).toBeLessThanOrEqual(afterResumeMs + 60 * 60_000 + 1000);
    expect(rollingById.get(rollingSupOldId)!.status).toBe('paused');

    await orgResumed.exec('email.sequence.pause', { id: seqId });
    await orgStillPaused.exec('email.sequence.pause', { id: pausedGuardSeqId });
  });

  it('preserves concurrent manual stop and skips disabled-app or non-active-tenant enrollments on email.guard.resume (#13350)', async () => {
    const waitForLock = async (blockerPid: number, label: string) => {
      const observer = new pg.Client({ connectionString: adminUrl });
      await observer.connect();
      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const res = await observer.query<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1
                 FROM pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid()
                  AND $1::int = ANY(pg_catalog.pg_blocking_pids(pid))
             ) AS waiting`,
            [blockerPid],
          );
          if (res.rows[0]?.waiting) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`Timed out waiting for backend blocked by ${label} (pid ${blockerPid})`);
      } finally {
        await observer.end();
      }
    };

    const seedPausedOrg = async (suffix: string, contactEmails: string[]) => {
      const org = await makeOrg(suffix);
      const created = await org.exec<EmailSequenceDetail>('email.sequence.create', {
        name: `Chuỗi kiểm tra #13350 ${suffix}`,
        topicId: org.topic.id,
        steps: [
          { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung 1' }] },
          { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Nội dung 2' }] },
        ],
      });
      const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id });
      await org.exec<EmailSequenceDetail>('email.sequence.decide', {
        id: created.id,
        decision: 'approve',
        expectedContentHash: sub.currentContentHash,
      });
      const enrollmentIds: string[] = [];
      await admin(async (c) => {
        await c.query(
          `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
           VALUES ($1, now(), 'complaint_rate')
           ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
          [org.orgId],
        );
      });
      for (const email of contactEmails) {
        const contact = await org.exec<{ id: string }>('email.contact.create', {
          email,
          name: email,
          topicIds: [org.topic.id],
          consentBasis: 'in_person',
          consentSource: 'front_desk',
        });
        const enrId = randomUUID();
        enrollmentIds.push(enrId);
        await admin(async (c) => {
          await c.query(
            `DELETE FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
            [org.orgId, contact.id],
          );
          await c.query(
            `INSERT INTO ludy_email.sequence_enrollment
               (org_id, id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, stopped_at, updated_at)
             VALUES ($1, $2, $3, $4, 'paused', 0, NULL, now() - interval '2 hours', now() - interval '10 minutes', now() - interval '10 minutes')`,
            [org.orgId, enrId, created.id, contact.id],
          );
        });
      }
      return { org, seqId: created.id, enrollmentIds };
    };

    // 1. Concurrent manual stop wins over email.guard.resume recovery UPDATE (AND e.status = 'paused' re-check).
    const race = await seedPausedOrg('race-13350', ['race-stop@example.test', 'race-keep@example.test']);
    const [stoppedId, keepId] = race.enrollmentIds as [string, string];
    const cStop = new pg.Client({ connectionString: adminUrl });
    await cStop.connect();
    let stopCommitted = false;
    try {
      const { rows: pidRows } = await cStop.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
      const stopPid = pidRows[0]!.pid;
      await cStop.query('BEGIN');
      await cStop.query(
        `UPDATE ludy_email.sequence_enrollment
            SET status = 'stopped_manual',
                next_send_at = NULL,
                stopped_at = now(),
                updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [race.org.orgId, stoppedId],
      );

      const resumePromise = race.org.exec('email.guard.resume', { reason: 'Concurrent manual stop race check' });
      await waitForLock(stopPid, 'concurrent stop_enrollment');
      await cStop.query('COMMIT');
      stopCommitted = true;
      await resumePromise;
    } finally {
      if (!stopCommitted) {
        await cStop.query('ROLLBACK').catch(() => {});
      }
      await cStop.end();
    }

    const raceRows = await admin(async (c) => {
      const enrs = await c.query<{ id: string; status: string; next_send_at: Date | null; stopped_at: Date | null }>(
        `SELECT id, status, next_send_at, stopped_at
           FROM ludy_email.sequence_enrollment
          WHERE id = ANY($1::uuid[])`,
        [[stoppedId, keepId]],
      );
      const audit = await c.query<{ recovered: string | null }>(
        `SELECT detail->>'recoveredPausedSequenceEnrollments' AS recovered
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'email.guard.resume'
          ORDER BY occurred_at DESC
          LIMIT 1`,
        [race.org.orgId],
      );
      return { enrs: enrs.rows, recovered: audit.rows[0]?.recovered ?? null };
    });
    const raceById = new Map(raceRows.enrs.map((r) => [r.id, r]));
    expect(raceById.get(stoppedId)!.status).toBe('stopped_manual');
    expect(raceById.get(stoppedId)!.next_send_at).toBeNull();
    expect(raceById.get(stoppedId)!.stopped_at).not.toBeNull();
    expect(raceById.get(keepId)!.status).toBe('active');
    expect(raceById.get(keepId)!.stopped_at).toBeNull();
    expect(raceRows.recovered).toBe('1');
    await race.org.exec('email.sequence.pause', { id: race.seqId });

    // 2. Non-active (offboarding) tenant enrollments are not reactivated on email.guard.resume.
    const offboard = await seedPausedOrg('offboard-13350', ['offboard-paused@example.test']);
    const [offboardEnrId] = offboard.enrollmentIds as [string];
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [offboard.org.orgId]);
      await c.query('COMMIT');
    });
    await offboard.org.exec('email.guard.resume', { reason: 'Offboarding tenant guard resume check' });
    const offboardState = await admin((c) =>
      c.query<{ status: string; next_send_at: Date | null }>(
        `SELECT status, next_send_at FROM ludy_email.sequence_enrollment WHERE id = $1`,
        [offboardEnrId],
      ),
    );
    expect(offboardState.rows[0]).toEqual({ status: 'paused', next_send_at: null });

    // 3. Disabled email app (apps_off flipped before recovery CTE executes) prevents reactivation via org_app_on.
    const appOff = await seedPausedOrg('appoff-13350', ['appoff-paused@example.test']);
    const [appOffEnrId] = appOff.enrollmentIds as [string];
    const cDisable = new pg.Client({ connectionString: adminUrl });
    await cDisable.connect();
    let disableCommitted = false;
    try {
      const { rows: pidRows } = await cDisable.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
      const disablePid = pidRows[0]!.pid;
      await cDisable.query('BEGIN');
      await cDisable.query(`UPDATE ludy_email.marketing_setting SET updated_at = now() WHERE org_id = $1`, [
        appOff.org.orgId,
      ]);
      await cDisable.query(
        `UPDATE ludy_kernel.tenant
            SET apps_off = ARRAY['email']::text[],
                apps_version = apps_version + 1
          WHERE org_id = $1`,
        [appOff.org.orgId],
      );
      const resumePromise = appOff.org.exec('email.guard.resume', { reason: 'App-off guard resume check' });
      await waitForLock(disablePid, 'email app disable');
      await cDisable.query('COMMIT');
      disableCommitted = true;
      await resumePromise;
    } finally {
      if (!disableCommitted) {
        await cDisable.query('ROLLBACK').catch(() => {});
      }
      await cDisable.end();
    }

    const appOffState = await admin(async (c) => {
      const enr = await c.query<{ status: string; next_send_at: Date | null }>(
        `SELECT status, next_send_at FROM ludy_email.sequence_enrollment WHERE id = $1`,
        [appOffEnrId],
      );
      const audit = await c.query<{ recovered: string | null }>(
        `SELECT detail->>'recoveredPausedSequenceEnrollments' AS recovered
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'email.guard.resume'
          ORDER BY occurred_at DESC
          LIMIT 1`,
        [appOff.org.orgId],
      );
      return { enr: enr.rows[0]!, recovered: audit.rows[0]?.recovered ?? null };
    });
    expect(appOffState.enr).toEqual({ status: 'paused', next_send_at: null });
    expect(appOffState.recovered).toBe('0');
  });

  it('rejects untrusted or arbitrary fast-path defer params and verifies live guard/cap state (#13350)', async () => {
    const org = await makeOrg('defer-val-13350');
    const created = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chuỗi kiểm tra fast-path defer',
      topicId: org.topic.id,
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung 1' }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Nội dung 2' }] },
      ],
    });
    const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id });
    await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: created.id,
      decision: 'approve',
      expectedContentHash: sub.currentContentHash,
    });

    const contact = await org.exec<{ id: string }>('email.contact.create', {
      email: 'defer-val@example.test',
      name: 'Defer Validation Contact',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const enrRes = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
        [org.orgId, created.id, contact.id],
      ),
    );
    const enrollmentId = enrRes.rows[0]!.id;
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, enrollmentId],
      ),
    );

    const sweepActor = { type: 'system', component: 'email.sequence' } as const;
    const otherActor = { type: 'system', component: 'other.component' } as const;

    // 1. Untrusted system actor cannot pass fast-path deferral hints.
    await expect(
      worker.execute(
        'email.sequence.dispatch_enrollment',
        {
          enrollmentId,
          orgEmailDeferReason: 'guard_paused',
          orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
        },
        { actor: otherActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Unpaired reason/until parameters are rejected.
    await expect(
      worker.execute(
        'email.sequence.dispatch_enrollment',
        { enrollmentId, orgEmailDeferReason: 'guard_paused' },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      worker.execute(
        'email.sequence.dispatch_enrollment',
        { enrollmentId, orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString() },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // 3. Far-future orgEmailDeferUntil exceeding allowed window is rejected.
    await expect(
      worker.execute(
        'email.sequence.dispatch_enrollment',
        {
          enrollmentId,
          orgEmailDeferReason: 'guard_paused',
          orgEmailDeferUntil: new Date(Date.now() + 7 * 60 * 60_000).toISOString(),
        },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      worker.execute(
        'email.sequence.dispatch_enrollment',
        {
          enrollmentId,
          orgEmailDeferReason: 'daily_cap',
          orgEmailDeferUntil: new Date(vietnamDayBounds(vietnamToday(new Date())).end.getTime() + 60 * 60_000).toISOString(),
        },
        { actor: sweepActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // 4. Valid-window hint when guard is NOT actually paused does not falsely defer; dispatch proceeds normally.
    const sentWhenUnpaused = await worker.execute<{ action: string; stepOrder?: number }>(
      'email.sequence.dispatch_enrollment',
      {
        enrollmentId,
        orgEmailDeferReason: 'guard_paused',
        orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(sentWhenUnpaused.action).toBe('sent');
    expect(sentWhenUnpaused.stepOrder).toBe(1);

    // 5. Valid-window daily_cap hint when daily cap is NOT reached also falls through and sends Step 2.
    await admin((c) =>
      c.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, enrollmentId],
      ),
    );
    const sentWhenUnderCap = await worker.execute<{ action: string; stepOrder?: number }>(
      'email.sequence.dispatch_enrollment',
      {
        enrollmentId,
        orgEmailDeferReason: 'daily_cap',
        orgEmailDeferUntil: vietnamDayBounds(vietnamToday(new Date())).end.toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(sentWhenUnderCap.action).toBe('sent');
    expect(sentWhenUnderCap.stepOrder).toBe(2);

    // 6. Valid-window hint from trusted sweep actor when guard IS paused uses fast-path deferral.
    const contact2 = await org.exec<{ id: string }>('email.contact.create', {
      email: 'defer-fastpath@example.test',
      name: 'Fast Path Paused',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const enr2Res = await admin((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
        [org.orgId, created.id, contact2.id],
      ),
    );
    const enr2Id = enr2Res.rows[0]!.id;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason)
         VALUES ($1, now(), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'`,
        [org.orgId],
      );
      await c.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [org.orgId, enr2Id],
      );
    });
    const fastDeferred = await worker.execute<{ action: string; deferReason?: string }>(
      'email.sequence.dispatch_enrollment',
      {
        enrollmentId: enr2Id,
        orgEmailDeferReason: 'guard_paused',
        orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
      { actor: sweepActor, orgId: org.orgId },
    );
    expect(fastDeferred.action).toBe('deferred');
    expect(fastDeferred.deferReason).toBe('guard_paused');
    const fastAudit = await admin((c) =>
      c.query<{ fast_path: string | null }>(
        `SELECT detail->>'fastPath' AS fast_path
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'email.sequence.dispatch_enrollment'
          ORDER BY occurred_at DESC
          LIMIT 1`,
        [org.orgId],
      ),
    );
    expect(fastAudit.rows[0]?.fast_path).toBe('true');

    await org.exec('email.sequence.pause', { id: created.id });
  });
});
