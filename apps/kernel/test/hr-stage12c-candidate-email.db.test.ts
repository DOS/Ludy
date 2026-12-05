// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12C (#6672 S12-3) PostgreSQL 17 DB integration tests:
// 1. 1-click candidate recruiting email delivery (`interview_invite`, `rejection_thankyou`, `offer_letter`) via Email E1-E4.
// 2. Verified 1-time booking URL attachment (refuses forged/cross-candidate tokens, careers fallback without fake tokens).
// 3. Worker queue settlement (`runMailJob` + `processMailEvent` for `sent`, `delivered`, `bounced`, `suppressed`, `failed`).
// 4. Metered Ly `hr.candidate_email_draft` with strict placeholder-only LLM prompt (0 real PII), `forbiddenNames` leak guard,
//    budget exhaustion & AI-off deterministic fallback, and `autoRejected: false`.
// 5. RBAC, cross-org + real Postgres `le_scope` RLS (`SET LOCAL ROLE ludy_tenant`), write/delete guards (`42501`),
//    PDPL `hr.recruiting.candidate.erase` scrubbing, and `org_purge`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, metered, type AiConfig } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateEmailDeliveryView,
  HrCandidateEmailDraftAsk,
  HrCandidateEmailSendResult,
  HrCandidateEraseResult,
  HrCandidateWritten,
  HrInterviewBookingLinkCreated,
  HrOpeningWritten,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail, SendResult } from '@ludy/mail';
import { hrCommands, hrQueries, type HrCandidateEmailDraftSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateCandidateEmailDraft, hrCandidateEmailAi } from '../src/hr-candidate-email-ai.ts';
import { processMailEvent } from '../src/mail-events.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOOP_STORE: BlobStore = {
  put: async () => 'gen-0',
  get: async () => new Uint8Array(),
  delete: async () => {},
};

function futureSlot(daysAhead: number, startHourUtc: number, durationMin = 45) {
  const base = new Date(Date.now() + daysAhead * 86_400_000);
  base.setUTCHours(startHourUtc, 0, 0, 0);
  return {
    startIso: base.toISOString(),
    endIso: new Date(base.getTime() + durationMin * 60_000).toISOString(),
  };
}

function makeMockMailer(handler?: (mail: OutboundMail) => SendResult) {
  const sent: OutboundMail[] = [];
  const mailer: MailProvider = {
    name: 'smtp',
    enabled: true,
    sendRetrySafety: 'never',
    send: async (mail) => {
      sent.push(mail);
      if (handler) return handler(mail);
      return { status: 'accepted', providerMessageId: `msg-${randomUUID()}` };
    },
  };
  return { mailer, sent };
}

suite('HR Stage 12C 1-click candidate recruiting email delivery (#6672)', () => {
  const dbName = `ludy_test_hr12c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (roleName: 'owner' | 'admin' | 'member' | 'viewer', displayName: string) =>
      upsertIdentity(db, {
        issuer: 'hr12c',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Trần Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Lê Quản Trị HR');
    const member = await person('member', 'Phạm Nhân Viên');
    const viewer = await person('viewer', 'Hoàng Người Xem');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Công ty Stage12C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: UserActor = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 8 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store: NOOP_STORE })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('delivers 3 recruiting templates via Email E1-E4, settles delivered/bounced/suppressed, drafts with 0-PII Ly, enforces RLS & guards, scrubs PDPL, and purges cleanly', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();

    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Cần Thơ', 'branch', $2) RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;

    const opening = await o1.exec<HrOpeningWritten>(o1.owner, 'hr.recruiting.opening.add', {
      title: 'Kỹ sư Backend Go',
      publicEnabled: true,
    });

    const cand = await o1.exec<HrCandidateWritten>(o1.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Nguyễn Minh Anh',
      email: 'minhanh@hr.test',
      phone: '0901234567',
      source: 'direct',
    });

    const candNoEmail = await o1.exec<HrCandidateWritten>(o1.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Trần Thiếu Email',
      source: 'direct',
    });

    const candBranch = await o1.exec<HrCandidateWritten>(o1.owner, 'hr.recruiting.candidate.add', {
      legalEntityId: branchLeId,
      displayName: 'Lê Chi Nhánh',
      email: 'chinhanh@hr.test',
      source: 'referral',
    });

    // 1. RBAC and validation guards.
    for (const actorId of [o1.member, o1.viewer]) {
      await expect(
        o1.query(actorId, 'hr.recruiting.email.list', { candidateId: cand.candidateId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o1.exec(actorId, 'hr.recruiting.email.send', {
          candidateId: cand.candidateId,
          templateKind: 'interview_invite',
          subject: 'Mời phỏng vấn',
          body: 'Chào bạn',
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o1.query(actorId, 'hr.recruiting.email.draft_read', {
          candidateId: cand.candidateId,
          templateKind: 'interview_invite',
          lang: 'vi',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      o1.exec(o1.owner, 'hr.recruiting.email_settle', {
        mailId: randomUUID(),
        outcome: 'sent',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      o2.query(o2.owner, 'hr.recruiting.email.list', { candidateId: cand.candidateId }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_NOT_FOUND', status: 404 });

    await expect(
      o1.exec(o1.admin, 'hr.recruiting.email.send', {
        candidateId: candNoEmail.candidateId,
        templateKind: 'interview_invite',
        subject: 'Mời phỏng vấn',
        body: 'Chào bạn',
        lang: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_EMAIL_MISSING', status: 422 });

    // Forged / non-existent booking token (43-char syntax check passed, DB hash missing) or non-interview template attachment must be refused.
    await expect(
      o1.exec(o1.admin, 'hr.recruiting.email.send', {
        candidateId: cand.candidateId,
        templateKind: 'interview_invite',
        subject: 'Mời phỏng vấn',
        body: 'Mời chọn giờ {{booking_link}}',
        includeBookingLink: true,
        bookingUrl: `/-/interview#${'f'.repeat(43)}`,
        lang: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID', status: 422 });

    await expect(
      o1.exec(o1.admin, 'hr.recruiting.email.send', {
        candidateId: cand.candidateId,
        templateKind: 'rejection_thankyou',
        subject: 'Cảm ơn',
        body: 'Cảm ơn bạn đã ứng tuyển',
        includeBookingLink: true,
        lang: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID', status: 422 });

    // 2. Interview invite with verified 1-time booking link via Email E1-E4 worker.
    const bookingLink = await o1.exec<HrInterviewBookingLinkCreated>(
      o1.admin,
      'hr.recruiting.interview_booking.create',
      {
        candidateId: cand.candidateId,
        interviewerUserId: o1.owner,
        slots: [futureSlot(3, 2), futureSlot(4, 7), futureSlot(5, 2)],
        expiresInHours: 48,
      },
    );

    const inviteSend = await o1.exec<HrCandidateEmailSendResult>(o1.admin, 'hr.recruiting.email.send', {
      candidateId: cand.candidateId,
      templateKind: 'interview_invite',
      subject: 'Mời phỏng vấn {{role_title}} tại {{company_name}}',
      body: 'Chào {{candidate_name}},\n\nChọn lịch tại {{booking_link}}',
      includeBookingLink: true,
      bookingUrl: `https://app.ludy.vn${bookingLink.path}`,
      lang: 'vi',
    });
    expect(inviteSend.status).toBe('queued');
    expect(inviteSend.includeBookingLink).toBe(true);
    expect(inviteSend.outboxId).toBeTruthy();

    const { mailer: inviteMailer, sent: inviteSentMails } = makeMockMailer(() => ({
      status: 'accepted',
      providerMessageId: 'pm-invite-1',
    }));
    const inviteJobResult = await runMailJob(
      {
        runtime: workerRt,
        workerDb,
        mailer: inviteMailer,
        templates: MAIL_TEMPLATES,
        publicUrl: 'https://app.ludy.vn',
        bounceDomain: 'in.ludy.example',
        sleep: async () => {},
      },
      { orgId: o1.orgId, messageId: inviteSend.outboxId! },
    );
    expect(inviteJobResult).toMatchObject({ action: 'recorded', outcome: 'sent' });
    expect(inviteSentMails).toHaveLength(1);
    expect(inviteSentMails[0]!.to).toBe('minhanh@hr.test');
    expect(inviteSentMails[0]!.text).toContain(`https://app.ludy.vn${bookingLink.path}`);
    expect(inviteSentMails[0]!.html).toContain(bookingLink.path);
    expect(
      `${inviteSentMails[0]!.subject}\n${inviteSentMails[0]!.text}\n${inviteSentMails[0]!.html}`,
    ).not.toMatch(/[\u2013\u2014]/u);

    // 3. Rejection thankyou + delivered webhook event settlement, plus Offer letter + bounce webhook settlement.
    const rejectSend = await o1.exec<HrCandidateEmailSendResult>(o1.admin, 'hr.recruiting.email.send', {
      candidateId: cand.candidateId,
      templateKind: 'rejection_thankyou',
      subject: 'Cảm ơn {{candidate_name}}',
      body: 'Cảm ơn bạn đã ứng tuyển {{role_title}} tại {{company_name}}.',
      lang: 'vi',
    });
    const offerSend = await o1.exec<HrCandidateEmailSendResult>(o1.owner, 'hr.recruiting.email.send', {
      candidateId: cand.candidateId,
      templateKind: 'offer_letter',
      subject: 'Job offer for {{role_title}}',
      body: 'Dear {{candidate_name}}, welcome to {{company_name}}!',
      lang: 'en',
    });

    // Also test careers link fallback without fake tokens on candBranch.
    const fallbackSend = await o1.exec<HrCandidateEmailSendResult>(o1.owner, 'hr.recruiting.email.send', {
      candidateId: candBranch.candidateId,
      templateKind: 'interview_invite',
      subject: 'Mời phỏng vấn chi nhánh',
      body: 'Chào {{candidate_name}}, hẹn gặp bạn!',
      includeBookingLink: true,
      lang: 'vi',
    });
    expect(fallbackSend.status).toBe('queued');

    const { mailer: eventMailer } = makeMockMailer((m) => ({
      status: 'accepted',
      providerMessageId: m.subject.includes('Job offer') ? 'pm-offer-bounce' : 'pm-reject-delivered',
    }));
    for (const msgId of [rejectSend.outboxId!, offerSend.outboxId!]) {
      await runMailJob(
        {
          runtime: workerRt,
          workerDb,
          mailer: eventMailer,
          templates: MAIL_TEMPLATES,
          publicUrl: 'https://app.ludy.vn',
          bounceDomain: 'in.ludy.example',
          sleep: async () => {},
        },
        { orgId: o1.orgId, messageId: msgId },
      );
    }

    await processMailEvent(
      { runtime: workerRt, workerDb },
      {
        provider: 'smtp',
        providerEventId: `ev-${randomUUID()}`,
        providerMessageId: 'pm-reject-delivered',
        kind: 'delivered',
        occurredAt: new Date().toISOString(),
        detail: {},
      },
    );
    await processMailEvent(
      { runtime: workerRt, workerDb },
      {
        provider: 'smtp',
        providerEventId: `ev-${randomUUID()}`,
        providerMessageId: 'pm-offer-bounce',
        kind: 'bounce_hard',
        occurredAt: new Date().toISOString(),
        detail: { smtpCode: '550' },
      },
    );

    const listAfterEvents = await o1.query<HrCandidateEmailDeliveryView[]>(o1.admin, 'hr.recruiting.email.list', {
      candidateId: cand.candidateId,
      limit: 50,
    });
    const byId = new Map(listAfterEvents.map((r) => [r.id, r]));
    expect(byId.get(inviteSend.deliveryId)?.status).toBe('sent');
    expect(byId.get(inviteSend.deliveryId)?.providerMessageId).toBe('pm-invite-1');
    expect(byId.get(rejectSend.deliveryId)?.status).toBe('delivered');
    expect(byId.get(offerSend.deliveryId)?.status).toBe('bounced');
    expect(byId.get(offerSend.deliveryId)?.failureReason).toBe('HARD_BOUNCE');

    // 4. Suppression: pre-suppressed at queue time AND suppressed between queue & send.
    await o1.exec(o1.owner, 'kernel.mail.suppression.add', {
      email: 'blocked-cand@hr.test',
      scope: 'all',
    });
    const candSuppressed = await o1.exec<HrCandidateWritten>(o1.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Đỗ Đã Chặn',
      email: 'blocked-cand@hr.test',
      source: 'direct',
    });
    const suppressedAtSend = await o1.exec<HrCandidateEmailSendResult>(o1.admin, 'hr.recruiting.email.send', {
      candidateId: candSuppressed.candidateId,
      templateKind: 'rejection_thankyou',
      subject: 'Cảm ơn',
      body: 'Cảm ơn bạn',
      lang: 'vi',
    });
    expect(suppressedAtSend.status).toBe('suppressed');
    expect(suppressedAtSend.failureReason).toBe('MAIL_SUPPRESSED');

    const candLateSuppress = await o1.exec<HrCandidateWritten>(o1.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      displayName: 'Vũ Chặn Sau',
      email: 'late-block@hr.test',
      source: 'direct',
    });
    const lateQueued = await o1.exec<HrCandidateEmailSendResult>(o1.admin, 'hr.recruiting.email.send', {
      candidateId: candLateSuppress.candidateId,
      templateKind: 'rejection_thankyou',
      subject: 'Cảm ơn',
      body: 'Cảm ơn bạn',
      lang: 'vi',
    });
    expect(lateQueued.status).toBe('queued');
    await o1.exec(o1.owner, 'kernel.mail.suppression.add', {
      email: 'late-block@hr.test',
      scope: 'all',
    });
    const { mailer: unusedMailer, sent: unusedSent } = makeMockMailer();
    await runMailJob(
      {
        runtime: workerRt,
        workerDb,
        mailer: unusedMailer,
        templates: MAIL_TEMPLATES,
        publicUrl: 'https://app.ludy.vn',
        bounceDomain: 'in.ludy.example',
        sleep: async () => {},
      },
      { orgId: o1.orgId, messageId: lateQueued.outboxId! },
    );
    expect(unusedSent).toHaveLength(0);
    const lateList = await o1.query<HrCandidateEmailDeliveryView[]>(o1.admin, 'hr.recruiting.email.list', {
      candidateId: candLateSuppress.candidateId,
    });
    expect(lateList[0]?.status).toBe('suppressed');
    expect(lateList[0]?.failureReason).toBe('MAIL_SUPPRESSED');

    // 5. Metered Ly `hr.candidate_email_draft`: zero real PII sent to LLM, leak guard, budget exhaustion, AI-off fallback.
    const aiConfig: AiConfig = {
      baseURL: 'https://ai.example/v1',
      apiKey: 'test-key',
      model: 'test-model',
    };
    let capturedPromptPayload = '';
    const promptSpyReader = new InboxReader(aiConfig, {
      hrCandidateEmailDraft: async ({ prompt }) => {
        capturedPromptPayload = prompt;
        return metered('hr.candidate_email_draft', async () => ({
          output: {
            subject: 'Thư mời phỏng vấn {{role_title}} tại {{company_name}}',
            body:
              'Chào {{candidate_name}},\n\nMời bạn chọn lịch tại {{booking_link}} để trao đổi cùng {{company_name}}.',
          },
          usage: { inputTokens: 10, outputTokens: 20 },
        }));
      },
    });
    const portsFor = (ask: HrCandidateEmailDraftAsk) => ({
      read: () =>
        o1.query<HrCandidateEmailDraftSource>(o1.admin, 'hr.recruiting.email.draft_read', {
          candidateId: ask.candidateId,
          templateKind: ask.templateKind,
          includeBookingLink: ask.includeBookingLink ?? false,
          ...(ask.bookingUrl ? { bookingUrl: ask.bookingUrl } : {}),
          lang: ask.lang ?? 'vi',
        }),
      isAiStopped: async () => false,
      record: (auditInput: {
        candidateId: string;
        templateKind: 'interview_invite' | 'rejection_thankyou' | 'offer_letter';
        lang: 'vi' | 'en';
        includeBookingLink: boolean;
        aiReason: 'ok' | 'off' | 'budget' | 'rate_limited' | 'unavailable' | 'refused';
      }) => o1.exec(o1.admin, 'hr.recruiting.email.draft_audit', auditInput),
    });

    const aiDraft = await generateCandidateEmailDraft(
      hrCandidateEmailAi(promptSpyReader, new DraftBudget()),
      portsFor({
        candidateId: cand.candidateId,
        templateKind: 'interview_invite',
        includeBookingLink: true,
        bookingUrl: bookingLink.path,
        lang: 'vi',
        withAi: true,
      }),
      rt,
      o1.orgId,
      asUser(o1.admin),
      {
        candidateId: cand.candidateId,
        templateKind: 'interview_invite',
        includeBookingLink: true,
        bookingUrl: bookingLink.path,
        lang: 'vi',
        withAi: true,
      },
      { admit: async () => 'resv-1', record: async () => {} },
    );
    expect(aiDraft.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiDraft.autoRejected).toBe(false);
    expect(aiDraft.autoSent).toBe(false);
    expect(aiDraft.humanApprovalRequired).toBe(true);
    expect(capturedPromptPayload).not.toContain('Nguyễn Minh Anh');
    expect(capturedPromptPayload).not.toContain('minhanh@hr.test');
    expect(capturedPromptPayload).not.toContain('0901234567');
    expect(aiDraft.bodyPreview).toContain('Nguyễn Minh Anh');
    expect(aiDraft.bodyPreview).toContain(bookingLink.path);

    // AI-off deterministic parity
    const offDraft = await generateCandidateEmailDraft(
      hrCandidateEmailAi(null, new DraftBudget()),
      portsFor({ candidateId: cand.candidateId, templateKind: 'rejection_thankyou', lang: 'en' }),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { candidateId: cand.candidateId, templateKind: 'rejection_thankyou', lang: 'en', withAi: false },
    );
    expect(offDraft.ai).toEqual({ ok: false, reason: 'off' });
    expect(offDraft.autoRejected).toBe(false);
    expect(offDraft.bodyPreview).toContain('Nguyễn Minh Anh');
    expect(offDraft.subjectPreview).toContain('Kỹ sư Backend Go');

    // Leak guard refuses LLM response echoing candidate name
    const leakyReader = new InboxReader(aiConfig, {
      hrCandidateEmailDraft: async () => ({
        output: {
          subject: 'Mời Nguyễn Minh Anh',
          body: 'Chào {{candidate_name}}',
        },
        usage: { inputTokens: 10, outputTokens: 20 },
      }),
    });
    const refusedDraft = await generateCandidateEmailDraft(
      hrCandidateEmailAi(leakyReader, new DraftBudget()),
      portsFor({ candidateId: cand.candidateId, templateKind: 'interview_invite', lang: 'vi' }),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { candidateId: cand.candidateId, templateKind: 'interview_invite', lang: 'vi', withAi: true },
      { admit: async () => 'resv-2', record: async () => {} },
    );
    expect(refusedDraft.ai).toEqual({ ok: false, reason: 'refused' });
    expect(refusedDraft.autoRejected).toBe(false);

    // Budget exhaustion falls back deterministically
    const budgetDraft = await generateCandidateEmailDraft(
      hrCandidateEmailAi(promptSpyReader, new DraftBudget()),
      portsFor({ candidateId: cand.candidateId, templateKind: 'offer_letter', lang: 'vi' }),
      rt,
      o1.orgId,
      asUser(o1.admin),
      { candidateId: cand.candidateId, templateKind: 'offer_letter', lang: 'vi', withAi: true },
      {
        admit: async () => {
          throw new AiBudgetExhaustedError('module', 'monthly');
        },
        record: async () => {},
      },
    );
    expect(budgetDraft.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetDraft.bodyPreview).toContain('Kỹ sư Backend Go');

    // 6. Real Postgres `le_scope` RLS (`SET LOCAL ROLE ludy_tenant`), write guard, and SQL delete guard (`42501`).
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scopedRows = await leClient.query<{ id: string }>(
        `SELECT id FROM ludy_hr.candidate_email_delivery WHERE org_id = $1`,
        [o1.orgId],
      );
      expect(scopedRows.rows.map((r) => r.id)).toEqual([fallbackSend.deliveryId]);

      await expect(
        leClient.query(
          `UPDATE ludy_hr.candidate_email_delivery SET subject = 'Tampered' WHERE org_id = $1 AND id = $2`,
          [o1.orgId, fallbackSend.deliveryId],
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('HR_CANDIDATE_EMAIL_LOG_IMMUTABLE') });
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    await expect(
      adminPool.query(`DELETE FROM ludy_hr.candidate_email_delivery WHERE org_id = $1 AND id = $2`, [
        o1.orgId,
        inviteSend.deliveryId,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_CANDIDATE_EMAIL_DELETE_FORBIDDEN') });

    // 7. PDPL `hr.recruiting.candidate.erase` scrubs PII across all candidate_email_delivery rows while preserving candBranch.
    await o1.exec(o1.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: cand.candidateId,
      toStage: 'rejected',
    });
    const eraseRes = await o1.exec<HrCandidateEraseResult>(
      o1.owner,
      'hr.recruiting.candidate.erase',
      { candidateId: cand.candidateId },
      asMfa(o1.owner),
    );
    expect(eraseRes.candidateId).toBe(cand.candidateId);
    expect(eraseRes.erasedAt).toBeTruthy();

    const erasedRows = (
      await adminPool.query<{
        id: string;
        recipient_email: string | null;
        subject: string | null;
        body_preview: string | null;
        failure_reason: string | null;
        erased_at: Date | null;
      }>(
        `SELECT id, recipient_email, subject, body_preview, failure_reason, erased_at
         FROM ludy_hr.candidate_email_delivery WHERE org_id = $1 AND candidate_id = $2`,
        [o1.orgId, cand.candidateId],
      )
    ).rows;
    expect(erasedRows).toHaveLength(3);
    for (const row of erasedRows) {
      expect(row.recipient_email).toBeNull();
      expect(row.subject).toBeNull();
      expect(row.body_preview).toBeNull();
      expect(row.failure_reason).toBeNull();
      expect(row.erased_at).not.toBeNull();
    }

    // 8. `ludy_kernel.org_purge` deletes all o1 `candidate_email_delivery` rows cleanly ahead of candidate & job_opening.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
          randomUUID(),
          sha256Hex('stage12c-purge'),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }
    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 12C cleanup' });
    expect(purged.kind).toBe('purged');

    const remainingO1 = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.candidate_email_delivery WHERE org_id = $1`,
        [o1.orgId],
      )
    ).rows[0]?.c;
    expect(remainingO1).toBe('0');
    expect(o2.orgId).toBeTruthy();
  });
});
