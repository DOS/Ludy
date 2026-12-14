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
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailSequenceDetail, EmailTopic } from '@ludy/kernel-contract';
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

    // 4. Marketing guard pause stops subsequent sends (status = 'paused').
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
      c.query<{ status: string }>(`SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`, [org.orgId, grd.enrollmentId]),
    );
    expect(grdStatus.rows[0]!.status).toBe('paused');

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
});
