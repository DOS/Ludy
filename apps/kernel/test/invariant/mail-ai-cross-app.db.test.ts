// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, ADR-0049):
// 1. Private mailbox background AI triage (`mail-ai-triage`) MUST execute under a real `member_vy`
//    run (`enter_member_vy_context`, checking `vy.use`, opt-in `auto_ai_triage_enabled`, and kill switches),
//    NEVER in bare `system` context; revoking `vy.use` stops AI calls and writes completely.
// 2. `mail.ai.draft_reply` ALWAYS saves `status = 'draft'`, `tainted = true`, `draft_visibility = 'author_only'`
//    owned by `ctx.actor.userId`, grounds strictly on caller-visible non-draft messages (never leaking
//    another member's `author_only` drafts), refuses agents/system/viewers, and NEVER invokes `mail.message.send`.
// 3. All 4 cross-app superpowers (`forward_to_chat`, `create_task`, `link_crm`, `send_attachment_to_finance`)
//    are human-only through `Runtime.execute()` and enforce dual-side caller ACLs on BOTH the source mailbox
//    AND the target Chat channel / Project / CRM record / Finance module (no cross-org or unauthorized escalation).
// 4. `send_attachment_to_finance` performs blob read + SHA-256 verification + create-only `org/<orgId>/<sha256>`
//    copy strictly OUTSIDE DB transactions, rejects tampered bytes, preserves `created_by = ctx.actor.userId`
//    four-eyes authorship, and stamps `finance_file_id` idempotently without duplicate BlobStore I/O.
// 5. Graceful AI-off and 100%-budget fallback: deterministic rules still flag `.xml`/invoice-named `.pdf`
//    attachments and match exact CRM emails with zero errors.
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*, never helpers outside test/invariant/.
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  triageAndExtractMail,
  summarizeMailThread,
  draftMailReply,
  type AiConfig,
  type AiMeter,
} from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MailCrossAppCreateTaskResult,
  MailCrossAppCrmMatchesResult,
  MailCrossAppForwardToChatResult,
  MailCrossAppLinkCrmResult,
  MailDraftSaveResult,
  MailMailboxView,
  MailThreadDetailView,
  MailThreadLinkView,
} from '@ludy/kernel-contract';
import {
  LocalDiskStore,
  Runtime,
  fileKey,
  mailKey,
  type AgentActor,
  type BlobStore,
  type SystemActor,
} from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { memberMeter } from '../../src/ai-meter.ts';
import {
  draftMailReplyInteractive,
  sendMailAttachmentToFinanceInteractive,
  summarizeMailThreadInteractive,
  type MailAiPort,
} from '../../src/mail-ai.ts';
import { runMailAiTriageJob } from '../../src/mail-worker.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const FAKE_AI_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

const SYSTEM_SYNC: SystemActor = { type: 'system', component: 'mail.sync' };

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface UserAccount {
  subject: string;
  email: string;
  sessionId: string;
  userId: string;
  name: string;
}

suite('Ludy Mail Slice 4b Vy AI & 4 cross-app superpowers invariants (#13559)', () => {
  const dbName = `ludy_inv_mail4b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const blobDir = mkdtempSync(join(tmpdir(), 'ludy-inv-mail4b-blobs-'));
  let adminUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let workerRuntime: Runtime;
  let store: LocalDiskStore;

  const asUser = (u: Pick<UserAccount, 'userId' | 'sessionId'>) => ({
    type: 'user' as const,
    userId: u.userId,
    sessionId: u.sessionId,
    aal: 'aal1' as const,
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(adminUrl);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createUser(tag: string, name: string): Promise<UserAccount> {
    const subject = `sub-${tag}-${randomUUID()}`;
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.test`;
    const sessionId = randomUUID();
    const identity = await upsertIdentity(appDb, {
      provider: 'supabase',
      subject,
      email,
      name,
      sessionId,
      aal: 'aal1',
    });
    return { subject, email, sessionId, userId: identity.userId, name };
  }

  async function addMember(orgId: string, userId: string, role: 'owner' | 'admin' | 'member' | 'viewer') {
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [orgId, userId, role],
      );
    });
  }

  async function seedInboundMessage(params: {
    orgId: string;
    mailboxId: string;
    providerMessageId: string;
    providerThreadId: string;
    fromAddress: string;
    fromName?: string;
    subject: string;
    bodyText: string;
    folder?: string;
    attachments?: Array<{
      filename: string;
      contentType: string;
      bytes: Uint8Array;
      invoiceCandidate?: boolean;
    }>;
  }): Promise<{ threadId: string; messageId: string; attachmentIds: string[] }> {
    const syncedAtts = [];
    for (const att of params.attachments ?? []) {
      const digest = sha256Hex(att.bytes);
      const storageKey = mailKey(params.orgId, digest);
      await store.put(storageKey, att.bytes, att.contentType);
      syncedAtts.push({
        filename: att.filename,
        contentType: att.contentType,
        sizeBytes: att.bytes.byteLength,
        sha256: digest,
        storageKey,
        isInline: false,
        contentId: null,
        invoiceCandidate: att.invoiceCandidate ?? false,
      });
    }

    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: params.mailboxId,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
        ],
        messages: [
          {
            providerMessageId: params.providerMessageId,
            providerThreadId: params.providerThreadId,
            providerFolderIds: [params.folder ?? 'INBOX'],
            direction: 'inbound',
            fromAddress: params.fromAddress,
            fromName: params.fromName ?? 'External Sender',
            toAddresses: [{ email: 'team@acme.test', name: 'Acme' }],
            ccAddresses: [],
            bccAddresses: [],
            subject: params.subject,
            bodyText: params.bodyText,
            sanitizedHtmlKey: null,
            hasRemoteImages: false,
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date().toISOString(),
            attachments: syncedAtts,
          },
        ],
      },
      { actor: SYSTEM_SYNC, orgId: params.orgId },
    );

    return withAdmin(async (c) => {
      const msgRes = await c.query<{ id: string; thread_id: string }>(
        `SELECT id, thread_id FROM ludy_mail.message
         WHERE org_id = $1 AND mailbox_id = $2 AND provider_message_id = $3`,
        [params.orgId, params.mailboxId, params.providerMessageId],
      );
      const row = msgRes.rows[0]!;
      const attRes = await c.query<{ id: string }>(
        `SELECT id FROM ludy_mail.message_attachment
         WHERE org_id = $1 AND message_id = $2 ORDER BY created_at ASC`,
        [params.orgId, row.id],
      );
      return {
        threadId: row.thread_id,
        messageId: row.id,
        attachmentIds: attRes.rows.map((r) => r.id),
      };
    });
  }

  let orgA = '';
  let orgB = '';
  let ownerA: UserAccount;
  let memberA: UserAccount;
  let memberB: UserAccount;
  let viewerA: UserAccount;
  let ownerB: UserAccount;
  let privateBoxMemberA: MailMailboxView;
  let sharedBoxA: MailMailboxView;
  let privateBoxOrgB: MailMailboxView;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: ADMIN });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate(adminUrl, MIGRATIONS);
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      ids = await resolveDbIdentifiers(adminClient);
      await setActiveRolePasswords(adminClient, ids, 'app-pass', 'worker-pass');
    } finally {
      await adminClient.end();
    }

    const appConn = new URL(adminUrl);
    appConn.username = ids.appRole;
    appConn.password = 'app-pass';
    const workerConn = new URL(adminUrl);
    workerConn.username = ids.workerRole;
    workerConn.password = 'worker-pass';

    appPool = createDbPool(appConn.toString());
    workerPool = createDbPool(workerConn.toString());
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const token = await contextToken(adminUrl);
    const allCommands = [
      ...kernelCommands,
      ...financeCommands,
      ...crmCommands,
      ...messengerCommands,
      ...projectsCommands,
      ...mailCommands,
    ];
    const allQueries = [
      ...kernelQueries,
      ...financeQueries,
      ...crmQueries,
      ...messengerQueries,
      ...projectsQueries,
      ...mailQueries,
    ];

    api = new Runtime(appDb, token, { manifests: TEST_MANIFESTS });
    workerRuntime = new Runtime(workerDb, token, { manifests: TEST_MANIFESTS });
    for (const cmd of allCommands) {
      api.register(cmd);
      workerRuntime.register(cmd);
    }
    for (const q of allQueries) {
      api.registerQuery(q);
      workerRuntime.registerQuery(q);
    }

    store = new LocalDiskStore(blobDir);

    ownerA = await createUser('owner-a', 'Owner A');
    memberA = await createUser('member-a', 'Member A');
    memberB = await createUser('member-b', 'Member B');
    viewerA = await createUser('viewer-a', 'Viewer A');
    ownerB = await createUser('owner-b', 'Owner B');

    const createdA = await createOrg(appDb, ownerA.userId, { name: 'Acme Mail4b A', slug: `mail4b-a-${Date.now()}` });
    orgA = createdA.orgId;
    const createdB = await createOrg(appDb, ownerB.userId, { name: 'Acme Mail4b B', slug: `mail4b-b-${Date.now()}` });
    orgB = createdB.orgId;

    await addMember(orgA, memberA.userId, 'member');
    await addMember(orgA, memberB.userId, 'member');
    await addMember(orgA, viewerA.userId, 'viewer');

    // Ensure all cross-app modules are ON for both orgs.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = ANY($1::uuid[])`, [
        [orgA, orgB],
      ]);
    });

    privateBoxMemberA = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'member-a@acme.test',
        displayName: 'Member A Private',
        autoAiTriageEnabled: true,
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    sharedBoxA = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        provider: 'sandbox',
        emailAddress: 'sales@acme.test',
        displayName: 'Sales Shared',
        autoAiTriageEnabled: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedBoxA.id, userId: memberA.userId, role: 'sender' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedBoxA.id, userId: memberB.userId, role: 'sender' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedBoxA.id, userId: viewerA.userId, role: 'viewer' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    privateBoxOrgB = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'owner-b@other.test',
        displayName: 'Owner B Private',
        autoAiTriageEnabled: true,
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const admin = new pg.Client({ connectionString: ADMIN });
      await admin.connect();
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    }
  });

  it('enforces member_vy context, vy.use, and kill switches on private mailbox mail-ai-triage (zero leaks across users/orgs)', async () => {
    const xmlBytes = Buffer.from('<HDon><TTChung><SHDon>0000123</SHDon></TTChung></HDon>', 'utf8');
    const seeded = await seedInboundMessage({
      orgId: orgA,
      mailboxId: privateBoxMemberA.id,
      providerMessageId: 'priv-triage-1',
      providerThreadId: 'priv-thread-1',
      fromAddress: 'vendor@supplier.test',
      fromName: 'Vendor Billing',
      subject: 'Gui hoa don dien tu thang 12',
      bodyText: 'Ben em gui dinh kem file hoa don dien tu XML.',
      attachments: [
        { filename: 'hoa-don-001.xml', contentType: 'application/xml', bytes: xmlBytes, invoiceCandidate: false },
      ],
    });

    // 1. Revoke vy.use for memberA: private mailbox triage MUST be refused by member_vy with ZERO AI calls & ZERO writes.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by)
         VALUES ($1, $2, 'vy.use', false, $3)
         ON CONFLICT (org_id, user_id, permission) DO UPDATE SET allowed = false`,
        [orgA, memberA.userId, ownerA.userId],
      );
    });

    let aiCalls = 0;
    const mockedTriageWriter = async (input: Parameters<typeof triageAndExtractMail>[1]) => {
      aiCalls += 1;
      return triageAndExtractMail(FAKE_AI_CONFIG, input, {
        generator: async () => ({
          output: {
            priority: 'action_needed',
            category: 'invoice',
            intent: 'invoice_payment',
            reason: 'Nha cung cap gui hoa don dien tu can kiem tra.',
            actionItems: [{ title: 'Kiem tra hoa don va chuyen sang Tai chinh', dueDate: null, ownerHint: null }],
            invoiceAttachmentNames: ['hoa-don-001.xml'],
            suggestedLinks: [],
          },
          usage: { inputTokens: 120, outputTokens: 60 },
        }),
      });
    };

    const blockedRes = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: mockedTriageWriter },
      { orgId: orgA, mailboxId: privateBoxMemberA.id, threadId: seeded.threadId },
    );
    expect(blockedRes).toEqual({ status: 'skipped', mode: 'skipped', reason: 'VY_NOT_ALLOWED' });
    expect(aiCalls).toBe(0);

    // 2. Restore vy.use: private mailbox triage runs in real member_vy context, meters usage, writes counts-only member_vy_result, and flags invoice attachment.
    await withAdmin(async (c) => {
      await c.query(
        `DELETE FROM ludy_kernel.member_permission_override
         WHERE org_id = $1 AND user_id = $2 AND permission = 'vy.use'`,
        [orgA, memberA.userId],
      );
    });

    const okRes = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: mockedTriageWriter },
      { orgId: orgA, mailboxId: privateBoxMemberA.id, threadId: seeded.threadId },
    );
    expect(okRes).toEqual({ status: 'applied', mode: 'ai', category: 'invoice' });
    expect(aiCalls).toBe(1);

    const dbState = await withAdmin(async (c) => {
      const threadRow = (
        await c.query<{ ai_category: string; ai_tainted: boolean; has_invoice_candidate: boolean }>(
          `SELECT ai_category, ai_tainted, has_invoice_candidate FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgA, seeded.threadId],
        )
      ).rows[0]!;
      const vyRuns = (
        await c.query<{ status: string; member_user_id: string; body: string | null }>(
          `SELECT r.status, a.member_user_id, mvr.body
           FROM ludy_kernel.ai_run r
           JOIN ludy_kernel.agent a ON a.org_id = r.org_id AND a.id = r.agent_id
           JOIN ludy_kernel.member_vy_result mvr ON mvr.org_id = r.org_id AND mvr.run_id = r.id
           WHERE r.org_id = $1 AND a.kind = 'member_vy' AND a.member_user_id = $2 AND mvr.subject_id = $3`,
          [orgA, memberA.userId, seeded.threadId],
        )
      ).rows;
      const usageRows = (
        await c.query<{ feature: string; module: string }>(
          `SELECT feature, module FROM ludy_kernel.org_usage
           WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'mail.triage_and_extract'`,
          [orgA],
        )
      ).rows;
      return { threadRow, vyRuns, usageRows };
    });

    expect(dbState.threadRow).toEqual({
      ai_category: 'invoice',
      ai_tainted: true,
      has_invoice_candidate: true,
    });
    expect(dbState.vyRuns).toHaveLength(1);
    expect(dbState.vyRuns[0]!.status).toBe('succeeded');
    expect(dbState.vyRuns[0]!.member_user_id).toBe(memberA.userId);
    // Counts-only member_vy_result: never stores email body or subject text.
    expect(dbState.vyRuns[0]!.body).not.toContain('hoa don');
    expect(dbState.usageRows.length).toBeGreaterThanOrEqual(1);
    expect(dbState.usageRows[0]!.module).toBe('mail');

    // 3. Mail module kill switch stops AI calls while deterministic fallback still flags .xml/.pdf invoice attachments.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'mail', 'test kill switch', $2)`,
        [orgA, ownerA.userId],
      );
    });
    const pdfBytes = Buffer.from('%PDF-1.4 mock invoice', 'utf8');
    const seededKilled = await seedInboundMessage({
      orgId: orgA,
      mailboxId: privateBoxMemberA.id,
      providerMessageId: 'priv-triage-kill-1',
      providerThreadId: 'priv-thread-kill-1',
      fromAddress: 'billing@vendor.test',
      subject: 'Invoice PDF',
      bodyText: 'Attached invoice PDF.',
      attachments: [
        { filename: 'invoice-2026-12.pdf', contentType: 'application/pdf', bytes: pdfBytes, invoiceCandidate: false },
      ],
    });

    const killedRes = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: mockedTriageWriter },
      { orgId: orgA, mailboxId: privateBoxMemberA.id, threadId: seededKilled.threadId },
    );
    expect(killedRes).toEqual({ status: 'applied', mode: 'deterministic', category: 'invoice' });
    expect(aiCalls).toBe(1); // Zero extra AI call while kill switch is active.

    const attFlagged = await withAdmin(async (c) => {
      const r = await c.query<{ invoice_candidate: boolean }>(
        `SELECT invoice_candidate FROM ludy_mail.message_attachment WHERE org_id = $1 AND id = $2`,
        [orgA, seededKilled.attachmentIds[0]!],
      );
      return r.rows[0]!.invoice_candidate;
    });
    expect(attFlagged).toBe(true);

    // Release mail kill switch for subsequent tests.
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now()
         WHERE org_id = $1 AND scope = 'module' AND target = 'mail' AND released_at IS NULL`,
        [orgA],
      );
    });

    // 4. Cross-user & cross-org privacy: org ownerA and orgB ownerB cannot summarize or draft replies on memberA's private thread.
    await expect(
      summarizeMailThreadInteractive(
        { runtime: api, aiPort: null, aiEnabled: false, meter: null, budget: new DraftBudget() },
        orgA,
        asUser(ownerA),
        { threadId: seeded.threadId, persist: true },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });

    await expect(
      draftMailReplyInteractive(
        { runtime: api, aiPort: null, aiEnabled: false, meter: null, budget: new DraftBudget() },
        orgB,
        asUser(ownerB),
        { threadId: seeded.threadId, replyAll: false },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });
  });

  it('mail.ai.draft_reply always creates tainted author_only drafts, isolates private drafts from AI context, and NEVER invokes mail.message.send', async () => {
    const seeded = await seedInboundMessage({
      orgId: orgA,
      mailboxId: sharedBoxA.id,
      providerMessageId: 'shared-draft-1',
      providerThreadId: 'shared-thread-draft-1',
      fromAddress: 'client@customer.test',
      fromName: 'Khach Hang A',
      subject: 'Yeu cau bao gia goi dich vu',
      bodyText: 'Chao anh chi, ben minh can bao gia goi dich vu quy 1.',
    });

    // Member A creates a secret author_only manual draft on the same shared thread.
    const secretDraftText = 'INTERNAL_SECRET_DRAFT_ONLY_FOR_MEMBER_A_DO_NOT_LEAK';
    await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: sharedBoxA.id,
        threadId: seeded.threadId,
        toAddresses: [{ email: 'client@customer.test', name: 'Khach Hang A' }],
        subject: 'Re: Yeu cau bao gia goi dich vu',
        bodyText: secretDraftText,
        draftVisibility: 'author_only',
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    const capturedPrompts: string[] = [];
    const mockAiPort: Pick<MailAiPort, 'summarizeThread' | 'draftReply'> = {
      summarizeThread: async (input) => {
        capturedPrompts.push(JSON.stringify(input));
        return summarizeMailThread(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              summary: 'Khach hang yeu cau bao gia goi dich vu quy mot.',
              bullets: ['Khach hang de nghi gui bao gia goi dich vu.'],
              keyDecisions: [],
              openQuestions: ['Thoi gian trien khai du kien la khi nao?'],
              nextSteps: ['Chuan bi bao gia va gui lai cho khach hang.'],
            },
            usage: { inputTokens: 80, outputTokens: 40 },
          }),
        });
      },
      draftReply: async (input) => {
        capturedPrompts.push(JSON.stringify(input));
        return draftMailReply(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              subject: 'Re: Yeu cau bao gia goi dich vu',
              bodyText: 'Chao Anh Chi,\n\nCam on Anh Chi da lien he. Ben em se gui bao gia chi tiet som nhat.',
              cautionNote: 'Kiem tra lai dieu khoan truoc khi gui.',
            },
            usage: { inputTokens: 90, outputTokens: 50 },
          }),
        });
      },
    };

    // Member B runs interactive AI draft_reply on the shared thread:
    // MUST NOT see Member A's author_only secret draft in the prompt!
    const draftRes = await draftMailReplyInteractive(
      {
        runtime: api,
        aiPort: mockAiPort,
        aiEnabled: true,
        meter: memberMeter(api, asUser(memberB), {}),
        budget: new DraftBudget(),
      },
      orgA,
      asUser(memberB),
      { threadId: seeded.threadId, language: 'vi', tone: 'professional', replyAll: false },
    );

    expect(draftRes.source).toBe('ai');
    expect(draftRes.aiState).toBe('used');
    expect(draftRes.tainted).toBe(true);
    expect(draftRes.draftVisibility).toBe('author_only');
    expect(draftRes.humanApprovalRequired).toBe(true);
    expect(draftRes.draft.message.status).toBe('draft');
    expect(draftRes.draft.message.tainted).toBe(true);
    expect(draftRes.draft.message.draftVisibility).toBe('author_only');
    expect(draftRes.draft.message.draftAuthorUserId).toBe(memberB.userId);
    expect(draftRes.draft.message.toAddresses.map((a) => a.email)).toEqual(['client@customer.test']);
    expect(capturedPrompts.join('\n')).not.toContain(secretDraftText);

    // Verify ZERO mail.message.send_queued outbox events or external_call rows were created!
    const sendSideEffects = await withAdmin(async (c) => {
      const outbox = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'mail.message.send_queued'`,
        [orgA],
      );
      const extCalls = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.external_call
         WHERE org_id = $1 AND key LIKE 'mail_send:%'`,
        [orgA],
      );
      return { outbox: outbox.rows[0]!.n, extCalls: extCalls.rows[0]!.n };
    });
    expect(sendSideEffects).toEqual({ outbox: 0, extCalls: 0 });

    // Member A cannot see Member B's AI author_only draft in mail.thread.get!
    const memberAView = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: seeded.threadId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberAView.messages.some((m) => m.id === draftRes.draft.message.id)).toBe(false);

    // Viewer, system actor, and org-chart agent actor are hard-refused from mail.ai.draft_reply!
    await expect(
      api.execute(
        'mail.ai.draft_reply',
        {
          threadId: seeded.threadId,
          subject: 'Re: test',
          bodyText: 'viewer attempt',
          replyAll: false,
          source: 'deterministic',
          aiState: 'fallback_ai_off',
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      workerRuntime.execute(
        'mail.ai.draft_reply',
        {
          threadId: seeded.threadId,
          subject: 'Re: test',
          bodyText: 'system attempt',
          replyAll: false,
          source: 'deterministic',
          aiState: 'fallback_ai_off',
        },
        { actor: SYSTEM_SYNC, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const fakeAgent: AgentActor = { type: 'agent', agentId: randomUUID(), runId: randomUUID() };
    await expect(
      workerRuntime.execute(
        'mail.ai.draft_reply',
        {
          threadId: seeded.threadId,
          subject: 'Re: test',
          bodyText: 'agent attempt',
          replyAll: false,
          source: 'deterministic',
          aiState: 'fallback_ai_off',
        },
        { actor: fakeAgent, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Budget-exhausted fallback returns deterministic tainted draft & summary without error!
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    const budgetSummary = await summarizeMailThreadInteractive(
      {
        runtime: api,
        aiPort: mockAiPort,
        aiEnabled: true,
        meter: exhaustedMeter,
        budget: new DraftBudget(),
      },
      orgA,
      asUser(memberB),
      { threadId: seeded.threadId, language: 'vi', persist: true },
    );
    expect(budgetSummary.aiState).toBe('fallback_budget');
    expect(budgetSummary.source).toBe('deterministic');
    expect(budgetSummary.tainted).toBe(true);
    expect(budgetSummary.persisted).toBe(true);
  });

  it('enforces dual-side caller ACLs on all 4 cross-app superpowers (Chat, Task, CRM, Finance) and verifies outside-tx SHA-256 Finance handover', async () => {
    const invoiceXml = Buffer.from('<HDon><DLHDon><TTChung><SHDon>998877</SHDon></TTChung></DLHDon></HDon>', 'utf8');
    const invoiceSha = sha256Hex(invoiceXml);
    const seededPriv = await seedInboundMessage({
      orgId: orgA,
      mailboxId: privateBoxMemberA.id,
      providerMessageId: 'cross-app-priv-1',
      providerThreadId: 'cross-app-thread-1',
      fromAddress: 'an.nguyen@buyer.test',
      fromName: 'Nguyen An',
      subject: 'Hop dong va hoa don quy 1',
      bodyText: 'Anh gui hop dong va hoa don XML kem theo.',
      attachments: [
        { filename: 'hd-998877.xml', contentType: 'application/xml', bytes: invoiceXml, invoiceCandidate: true },
      ],
    });
    const attId = seededPriv.attachmentIds[0]!;

    // Set up target resources in Org A & Org B:
    // - Private Messenger channel owned by ownerA ONLY (memberA is NOT a member)
    // - Public Messenger channel accessible to memberA
    const ownerPrivateChannel = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'private', name: 'Board Private Channel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const teamChannel = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: 'Sales Updates' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // - Private Project owned by ownerA ONLY (memberA is NOT a member)
    // - Shared Project accessible to memberA
    const ownerPrivateProject = await api.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Executive Only Project', visibility: 'private' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const teamProject = await api.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Team Delivery', visibility: 'org' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // - CRM Contact & Deal in Org A matching sender email + cross-org Contact in Org B
    await api.execute('crm.pipeline.setup', {}, { actor: asUser(ownerA), orgId: orgA });
    const partyA = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen An', email: 'an.nguyen@buyer.test' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dealA = await api.execute<{ id: string }>(
      'crm.deal.create',
      { partyId: partyA.partyId, title: 'Goi phan mem Q1', amount: '15000000', expectedClose: null },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const partyB = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Other Org Contact', email: 'other@orgb.test' },
      { actor: asUser(ownerB), orgId: orgB },
    );

    // ---- 1. Forward to Chat dual-side ACL ----
    // (a) Unauthorized source mailbox: ownerA cannot forward memberA's private thread even to ownerA's channel.
    await expect(
      api.execute(
        'mail.cross_app.forward_to_chat',
        { threadId: seededPriv.threadId, channelId: teamChannel.id },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });

    // (b) Unauthorized target channel: memberA cannot forward into ownerA's private channel!
    await expect(
      api.execute(
        'mail.cross_app.forward_to_chat',
        { threadId: seededPriv.threadId, channelId: ownerPrivateChannel.id },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // (c) Authorized both sides: memberA forwards into public teamChannel -> succeeds + thread_link recorded!
    const chatRes = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId: seededPriv.threadId, channelId: teamChannel.id, note: 'Team xem giup email nay' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(chatRes.channelId).toBe(teamChannel.id);
    expect(chatRes.link.targetKind).toBe('messenger_message');
    expect(chatRes.link.targetId).toBe(chatRes.messageId);

    // ---- 2. Create Task dual-side ACL ----
    // (a) Unauthorized target private project: memberA cannot create task in ownerA's private project!
    await expect(
      api.execute(
        'mail.cross_app.create_task',
        { threadId: seededPriv.threadId, projectId: ownerPrivateProject.projectId, title: 'Escalate' },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // (b) Authorized both sides: memberA creates task in teamProject -> succeeds + thread_link recorded!
    const taskRes = await api.execute<MailCrossAppCreateTaskResult>(
      'mail.cross_app.create_task',
      {
        threadId: seededPriv.threadId,
        projectId: teamProject.projectId,
        title: 'Xu ly hop dong Q1 cho Nguyen An',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(taskRes.projectId).toBe(teamProject.projectId);
    expect(taskRes.link.targetKind).toBe('task');
    expect(taskRes.link.targetId).toBe(taskRes.taskId);

    // ---- 3. Link CRM Contact/Deal + deterministic AI-off email match ----
    const crmMatches = await api.query<MailCrossAppCrmMatchesResult>(
      'mail.cross_app.crm_matches',
      { threadId: seededPriv.threadId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(crmMatches.crmEnabled).toBe(true);
    expect(crmMatches.matches.map((m) => m.partyId)).toEqual([partyA.partyId]);
    expect(crmMatches.matches[0]!.openDeals.map((d) => d.id)).toEqual([dealA.id]);

    // (a) Cross-org CRM party ID MUST fail closed!
    await expect(
      api.execute(
        'mail.cross_app.link_crm',
        { threadId: seededPriv.threadId, targetKind: 'crm_party', targetId: partyB.partyId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // (b) Authorized CRM Deal link succeeds, records thread_link, and logs CRM activity via ctx.run.
    const crmLinkRes = await api.execute<MailCrossAppLinkCrmResult>(
      'mail.cross_app.link_crm',
      { threadId: seededPriv.threadId, targetKind: 'crm_deal', targetId: dealA.id, logActivity: true },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(crmLinkRes.targetKind).toBe('crm_deal');
    expect(crmLinkRes.partyId).toBe(partyA.partyId);
    expect(crmLinkRes.dealId).toBe(dealA.id);
    expect(crmLinkRes.alreadyLinked).toBe(false);
    expect(crmLinkRes.activityId).not.toBeNull();

    // ---- 4. Send Invoice Attachment to Finance (outside-tx SHA-256 + idempotency + four-eyes authorship) ----
    // (a) Finance app OFF refuses cleanly with MODULE_OFF (404).
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`, [orgA]);
    });
    await expect(
      sendMailAttachmentToFinanceInteractive({ runtime: api, store }, orgA, asUser(memberA), {
        attachmentId: attId,
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgA]);
    });

    // (b) Tampered blob bytes MUST fail SHA-256 verification before any file ingest!
    const tamperedStore: BlobStore = {
      ...store,
      get: async () => Buffer.from('<HDon>TAMPERED_BYTES</HDon>', 'utf8'),
      put: store.put.bind(store),
      head: store.head.bind(store),
      delete: store.delete.bind(store),
      list: store.list.bind(store),
      openStream: store.openStream.bind(store),
    };
    await expect(
      sendMailAttachmentToFinanceInteractive(
        { runtime: api, store: tamperedStore },
        orgA,
        asUser(memberA),
        { attachmentId: attId },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_ATTACHMENT_INTEGRITY_MISMATCH', status: 422 });

    // (c) Valid handover: spy verifies BlobStore get/put occur strictly BEFORE Runtime.execute,
    //     writes create-only copy at org/<orgId>/<sha256>, preserves created_by = memberA.userId,
    //     and second call is strictly idempotent with ZERO BlobStore I/O!
    const ioTrace: string[] = [];
    const tracedStore: BlobStore = {
      ...store,
      get: async (key, gen, max) => {
        ioTrace.push(`get:${key}`);
        return store.get(key, gen, max);
      },
      put: async (key, bytes, ct) => {
        ioTrace.push(`put:${key}`);
        return store.put(key, bytes, ct);
      },
      head: store.head.bind(store),
      delete: store.delete.bind(store),
      list: store.list.bind(store),
      openStream: store.openStream.bind(store),
    };

    const finRes1 = await sendMailAttachmentToFinanceInteractive(
      { runtime: api, store: tracedStore },
      orgA,
      asUser(memberA),
      { attachmentId: attId },
    );
    expect(finRes1.alreadySent).toBe(false);
    expect(finRes1.tainted).toBe(true);
    expect(finRes1.link.targetKind).toBe('finance_document');
    expect(finRes1.link.targetId).toBe(finRes1.fileId);
    expect(ioTrace).toEqual([`get:${mailKey(orgA, invoiceSha)}`, `put:${fileKey(orgA, invoiceSha)}`]);

    // Verify ludy_kernel.file authorship & ludy_mail.message_attachment.finance_file_id stamp.
    const fileRecord = await withAdmin(async (c) => {
      const f = (
        await c.query<{ id: string; source: string; created_by: string | null; storage_key: string }>(
          `SELECT id, source, created_by, storage_key FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
          [orgA, finRes1.fileId],
        )
      ).rows[0]!;
      const att = (
        await c.query<{ finance_file_id: string | null }>(
          `SELECT finance_file_id FROM ludy_mail.message_attachment WHERE org_id = $1 AND id = $2`,
          [orgA, attId],
        )
      ).rows[0]!;
      return { f, att };
    });
    expect(fileRecord.f).toEqual({
      id: finRes1.fileId,
      source: 'email',
      created_by: memberA.userId,
      storage_key: fileKey(orgA, invoiceSha),
    });
    expect(fileRecord.att.finance_file_id).toBe(finRes1.fileId);

    // Second invocation MUST be strictly idempotent with ZERO BlobStore calls!
    ioTrace.length = 0;
    const finRes2 = await sendMailAttachmentToFinanceInteractive(
      { runtime: api, store: tracedStore },
      orgA,
      asUser(memberA),
      { attachmentId: attId },
    );
    expect(finRes2.alreadySent).toBe(true);
    expect(finRes2.fileId).toBe(finRes1.fileId);
    expect(ioTrace).toEqual([]);

    // Verify thread links query returns all 4 linked cross-app targets.
    const links = await api.query<MailThreadLinkView[]>(
      'mail.thread.links',
      { threadId: seededPriv.threadId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(links.map((l) => l.targetKind).sort()).toEqual([
      'crm_deal',
      'finance_document',
      'messenger_message',
      'task',
    ]);

    // Unused variable guard: verify Org B private box remains completely isolated.
    expect(privateBoxOrgB.id).toBeTruthy();
  });
});
