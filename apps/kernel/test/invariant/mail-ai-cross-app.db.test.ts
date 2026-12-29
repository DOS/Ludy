// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, ADR-0049):
// 1. Private mailbox background AI triage (`mail-ai-triage`) preflights via metadata-only `mail.ai.triage_meta`
//    (never reading private bodies when `vy.use` is denied), enters a real `member_vy` run before loading private
//    message content or invoking AI, enforces org/module/agent kill switches, and strips derived triage fields
//    from org-wide `audit_event` rows for private mailboxes.
// 2. `mail.ai.draft_reply` ALWAYS saves `status = 'draft'`, `tainted = true`, `draft_visibility = 'author_only'`
//    owned by `ctx.actor.userId`, grounds strictly on caller-visible non-draft messages (never leaking another
//    member's `author_only` drafts), rejects recipient drift (`409 MAIL_THREAD_CHANGED`) when a new message arrives
//    mid-flight, refuses agents/system/viewers, releases `DraftBudget` cleanly across sequential calls, respects
//    per-member `agent`-scope kill switches, supports pre-LLM idempotency replay, and NEVER invokes `mail.message.send`.
// 3. All 4 cross-app superpowers (`forward_to_chat`, `create_task`, `link_crm`, `send_attachment_to_finance`)
//    are human-only through `Runtime.execute()` and enforce dual-side caller ACLs on BOTH the source mailbox
//    AND the target Chat channel / Project / CRM record / Finance module (no cross-org or unauthorized escalation).
// 4. `send_attachment_to_finance` performs blob read + SHA-256 verification + create-only `org/<orgId>/<sha256>`
//    copy strictly OUTSIDE DB transactions, rejects tampered bytes, refuses `409 FILE_SOURCE_CONFLICT` when bytes
//    collide with an existing non-document `import`/`sign_document` file, preserves `created_by = ctx.actor.userId`
//    four-eyes authorship, and stamps `finance_file_id` idempotently without duplicate BlobStore I/O.
// 5. Graceful AI-off and 100%-budget fallback: deterministic rules still flag `.xml`/invoice-named `.pdf`
//    attachments and match exact CRM emails with real `stageName` values and zero errors.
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
  draftMailReply,
  summarizeMailThread,
  triageAndExtractMail,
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
  MessengerMessageChannelRef,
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
import { createSessionStatusSource } from '../../src/sessions.ts';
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
const JWT_ISSUER = 'ludy-mail4b-inv';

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

  const asMfa = (u: Pick<UserAccount, 'userId' | 'sessionId'>) => ({
    type: 'user' as const,
    userId: u.userId,
    sessionId: u.sessionId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@mail4b.test`;
    const userId = await upsertIdentity(appDb, { issuer: JWT_ISSUER, subject, email, name });
    return { subject, email, sessionId: randomUUID(), userId, name };
  }

  async function addMember(
    orgId: string,
    owner: UserAccount,
    member: UserAccount,
    role: 'admin' | 'member' | 'viewer',
  ): Promise<void> {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: member.email, role },
      { actor: asMfa(owner), orgId },
    );
    await api.executeOrgless(
      'kernel.member.invite.accept',
      { token: acceptPath.split('#')[1] },
      { actor: asUser(member) },
    );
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
      await store.put(storageKey, att.bytes);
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
    const root = createDbClient(ADMIN as string);
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appConn = new URL(adminUrl);
    appConn.username = ids.role('app');
    appConn.password = 'test-app-pw';
    const workerConn = new URL(adminUrl);
    workerConn.username = ids.role('worker');
    workerConn.password = 'test-worker-pw';

    appPool = createDbPool({ connectionString: appConn.toString(), max: 6 });
    workerPool = createDbPool({ connectionString: workerConn.toString(), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registered = {
      commands: [
        ...kernelCommands,
        ...financeCommands,
        ...crmCommands,
        ...messengerCommands,
        ...projectsCommands,
        ...mailCommands,
      ],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...financeQueries,
        ...crmQueries,
        ...messengerQueries,
        ...projectsQueries,
        ...mailQueries,
      ],
    };

    api = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    store = new LocalDiskStore(blobDir);

    ownerA = await createUser('owner-a', 'Owner A');
    memberA = await createUser('member-a', 'Member A');
    memberB = await createUser('member-b', 'Member B');
    viewerA = await createUser('viewer-a', 'Viewer A');
    ownerB = await createUser('owner-b', 'Owner B');

    const createdA = await createOrg(api, asUser(ownerA), 'Acme Mail4b A');
    orgA = createdA.orgId;
    const createdB = await createOrg(api, asUser(ownerB), 'Acme Mail4b B');
    orgB = createdB.orgId;

    await addMember(orgA, ownerA, memberA, 'member');
    await addMember(orgA, ownerA, memberB, 'member');
    await addMember(orgA, ownerA, viewerA, 'viewer');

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
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces member_vy context, vy.use, kill switches, and audit privacy on private mailbox mail-ai-triage', async () => {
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

    // 1. Revoke vy.use for memberA: metadata preflight skips with ZERO triage_source reads, ZERO AI calls & ZERO writes.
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

    const queriedNames: string[] = [];
    const origQuery = workerRuntime.query.bind(workerRuntime);
    const spiedWorkerRuntime = new Proxy(workerRuntime, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return async <T,>(
            name: string,
            input: unknown,
            opts: Parameters<Runtime['query']>[2],
          ): Promise<T> => {
            queriedNames.push(name);
            return origQuery<T>(name, input, opts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const blockedRes = await runMailAiTriageJob(
      { runtime: spiedWorkerRuntime, triageWriter: mockedTriageWriter },
      { orgId: orgA, mailboxId: privateBoxMemberA.id, threadId: seeded.threadId },
    );
    expect(blockedRes).toEqual({ status: 'skipped', mode: 'skipped', reason: 'vy_not_allowed' });
    expect(aiCalls).toBe(0);
    // Private email bodies MUST NEVER be loaded via mail.ai.triage_source when vy.use is denied!
    expect(queriedNames).toContain('mail.ai.triage_meta');
    expect(queriedNames).not.toContain('mail.ai.triage_source');

    // 2. Restore vy.use: private mailbox triage runs in real member_vy context, meters usage, writes counts-only
    //    member_vy_result, flags invoice attachment, and strips derived fields from org audit_event!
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
        await c.query<{
          status: string;
          feature: string;
          module: string;
          member_user_id: string;
          body: string | null;
          agent_id: string;
        }>(
          `SELECT r.status, r.feature, r.module, a.member_user_id, mvr.body, a.id AS agent_id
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
      const auditRows = (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
           WHERE org_id = $1 AND command = 'mail.ai.triage_apply' AND outcome = 'ok'
           ORDER BY occurred_at DESC LIMIT 1`,
          [orgA],
        )
      ).rows;
      return { threadRow, vyRuns, usageRows, auditRows };
    });

    expect(dbState.threadRow).toEqual({
      ai_category: 'invoice',
      ai_tainted: true,
      has_invoice_candidate: true,
    });
    expect(dbState.vyRuns).toHaveLength(1);
    expect(dbState.vyRuns[0]!.status).toBe('succeeded');
    expect(dbState.vyRuns[0]!.feature).toBe('mail.triage_and_extract');
    expect(dbState.vyRuns[0]!.module).toBe('mail');
    expect(dbState.vyRuns[0]!.member_user_id).toBe(memberA.userId);
    expect(dbState.vyRuns[0]!.body).not.toContain('hoa don');
    expect(dbState.usageRows.length).toBeGreaterThanOrEqual(1);
    expect(dbState.usageRows[0]!.module).toBe('mail');

    // Org audit_event for private mailbox triage MUST NOT leak derived email category/priority/intent/counts.
    const privAudit = dbState.auditRows[0]!.detail;
    expect(privAudit.scope).toBe('private');
    expect(privAudit.category).toBeUndefined();
    expect(privAudit.priority).toBeUndefined();
    expect(privAudit.intent).toBeUndefined();
    expect(privAudit.actionItemCount).toBeUndefined();
    expect(privAudit.invoiceFlagged).toBeUndefined();

    // 3. Per-member agent-scope kill switch pauses interactive Mail AI for memberA!
    const memberVyAgentId = dbState.vyRuns[0]!.agent_id;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'agent', $2, 'agent pause test', $3)`,
        [orgA, memberVyAgentId, ownerA.userId],
      );
    });
    let agentPauseSummaryCalls = 0;
    const pausedSummary = await summarizeMailThreadInteractive(
      {
        runtime: api,
        aiPort: {
          summarizeThread: async (inp) => {
            agentPauseSummaryCalls += 1;
            return summarizeMailThread(FAKE_AI_CONFIG, inp);
          },
          draftReply: async (inp) => draftMailReply(FAKE_AI_CONFIG, inp),
        },
        aiEnabled: true,
        meter: memberMeter(api, asUser(memberA), {}),
        budget: new DraftBudget(),
      },
      orgA,
      asUser(memberA),
      { threadId: seeded.threadId, language: 'vi', persist: false },
    );
    expect(pausedSummary.aiState).toBe('fallback_paused');
    expect(pausedSummary.source).toBe('deterministic');
    expect(agentPauseSummaryCalls).toBe(0);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $3
         WHERE org_id = $1 AND scope = 'agent' AND target = $2 AND released_at IS NULL`,
        [orgA, memberVyAgentId, ownerA.userId],
      );
    });

    // 4. Mail module kill switch stops AI calls while deterministic fallback still flags .xml/.pdf invoice attachments.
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
    expect(aiCalls).toBe(1);

    const attFlagged = await withAdmin(async (c) => {
      const r = await c.query<{ invoice_candidate: boolean }>(
        `SELECT invoice_candidate FROM ludy_mail.message_attachment WHERE org_id = $1 AND id = $2`,
        [orgA, seededKilled.attachmentIds[0]!],
      );
      return r.rows[0]!.invoice_candidate;
    });
    expect(attFlagged).toBe(true);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $2
         WHERE org_id = $1 AND scope = 'module' AND target = 'mail' AND released_at IS NULL`,
        [orgA, ownerA.userId],
      );
    });

    // 5. Cross-user & cross-org privacy: org ownerA and orgB ownerB cannot summarize or draft replies on memberA's private thread.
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

  it('mail.ai.draft_reply enforces tainted author_only drafts, releases DraftBudget, prevents recipient drift, supports idempotency replay, and NEVER sends', async () => {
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
    let draftAiInvocations = 0;
    const sharedBudget = new DraftBudget();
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
        draftAiInvocations += 1;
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

    const draftIdemKey = randomUUID();
    // Member B runs interactive AI draft_reply on the shared thread using a shared DraftBudget.
    const draftRes = await draftMailReplyInteractive(
      {
        runtime: api,
        aiPort: mockAiPort,
        aiEnabled: true,
        meter: memberMeter(api, asUser(memberB), {}),
        budget: sharedBudget,
      },
      orgA,
      asUser(memberB),
      { threadId: seeded.threadId, language: 'vi', tone: 'professional', replyAll: false, idempotencyKey: draftIdemKey },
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

    // Pre-LLM idempotency replay: identical key & request returns cached draft with ZERO extra LLM calls!
    const draftReplay = await draftMailReplyInteractive(
      {
        runtime: api,
        aiPort: mockAiPort,
        aiEnabled: true,
        meter: memberMeter(api, asUser(memberB), {}),
        budget: sharedBudget,
      },
      orgA,
      asUser(memberB),
      { threadId: seeded.threadId, language: 'vi', tone: 'professional', replyAll: false, idempotencyKey: draftIdemKey },
    );
    expect(draftReplay.draft.message.id).toBe(draftRes.draft.message.id);
    expect(draftAiInvocations).toBe(1);

    // Reusing the same idempotencyKey with different parameters fails closed with 422 IDEMPOTENCY_MISMATCH before LLM!
    await expect(
      draftMailReplyInteractive(
        {
          runtime: api,
          aiPort: mockAiPort,
          aiEnabled: true,
          meter: memberMeter(api, asUser(memberB), {}),
          budget: sharedBudget,
        },
        orgA,
        asUser(memberB),
        { threadId: seeded.threadId, language: 'en', tone: 'concise', replyAll: true, idempotencyKey: draftIdemKey },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH', status: 422 });
    expect(draftAiInvocations).toBe(1);

    // Sequential interactive call on the SAME sharedBudget succeeds (proving ticket.release() freed the running lock!).
    const seqSummary = await summarizeMailThreadInteractive(
      {
        runtime: api,
        aiPort: mockAiPort,
        aiEnabled: true,
        meter: memberMeter(api, asUser(memberB), {}),
        budget: sharedBudget,
      },
      orgA,
      asUser(memberB),
      { threadId: seeded.threadId, language: 'vi', persist: true },
    );
    expect(seqSummary.aiState).toBe('used');
    expect(seqSummary.source).toBe('ai');
    expect(seqSummary.persisted).toBe(true);

    // Mid-flight PDPL erasure / content-mutation protection: stale sourceDigest on mail.ai.draft_reply
    // MUST fail closed with 409 MAIL_THREAD_CHANGED even when sourceMessageId still matches.
    const draftSourceView = await api.query<{ sourceMessageId: string | null; sourceDigest?: string }>(
      'mail.ai.draft_reply_source',
      { threadId: seeded.threadId },
      { actor: asUser(memberB), orgId: orgA },
    );
    expect(draftSourceView.sourceMessageId).toBe(seeded.messageId);
    expect(draftSourceView.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    await expect(
      api.execute(
        'mail.ai.draft_reply',
        {
          threadId: seeded.threadId,
          subject: 'Re: Yeu cau bao gia goi dich vu',
          bodyText: 'Stale reply generated before PDPL erasure',
          replyAll: false,
          sourceMessageId: seeded.messageId,
          sourceDigest: '0'.repeat(64),
          source: 'ai',
          aiState: 'used',
        },
        { actor: asUser(memberB), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });

    // Mid-flight recipient drift protection: if a new inbound message arrives before mail.ai.draft_reply persists,
    // binding to sourceMessageId MUST fail with 409 MAIL_THREAD_CHANGED instead of addressing the wrong sender!
    const secondInbound = await seedInboundMessage({
      orgId: orgA,
      mailboxId: sharedBoxA.id,
      providerMessageId: 'shared-draft-2',
      providerThreadId: 'shared-thread-draft-1',
      fromAddress: 'other.person@external.test',
      fromName: 'Other Person',
      subject: 'Re: Yeu cau bao gia goi dich vu',
      bodyText: 'Toi cung muon hoi them.',
    });
    expect(secondInbound.threadId).toBe(seeded.threadId);
    await expect(
      api.execute(
        'mail.ai.draft_reply',
        {
          threadId: seeded.threadId,
          subject: 'Re: Yeu cau bao gia goi dich vu',
          bodyText: 'Stale reply intended for client@customer.test',
          replyAll: false,
          sourceMessageId: seeded.messageId,
          source: 'ai',
          aiState: 'used',
        },
        { actor: asUser(memberB), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });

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

    // Budget-exhausted fallback returns deterministic tainted summary without error!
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
        budget: sharedBudget,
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

  it('enforces dual-side caller ACLs on all 4 cross-app superpowers (Chat, Task, CRM, Finance) and verifies outside-tx SHA-256 + source conflict', async () => {
    const invoiceXml = Buffer.from('<HDon><DLHDon><TTChung><SHDon>998877</SHDon></TTChung></DLHDon></HDon>', 'utf8');
    const invoiceSha = sha256Hex(invoiceXml);
    const importCollisionBytes = Buffer.from('PK\x03\x04mock-portal-import-workbook', 'utf8');
    const importCollisionSha = sha256Hex(importCollisionBytes);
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
        {
          filename: 'portal-import-collision.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          bytes: importCollisionBytes,
          invoiceCandidate: false,
        },
      ],
    });
    const attId = seededPriv.attachmentIds[0]!;
    const collidingAttId = seededPriv.attachmentIds[1]!;

    // Set up target resources in Org A & Org B:
    const ownerPrivateChannel = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'private', name: 'Board Private Channel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const teamChannel = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: 'Sales Updates', memberIds: [memberA.userId] },
      { actor: asUser(ownerA), orgId: orgA },
    );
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
    await expect(
      api.execute(
        'mail.cross_app.forward_to_chat',
        { threadId: seededPriv.threadId, channelId: teamChannel.id },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });

    await expect(
      api.execute(
        'mail.cross_app.forward_to_chat',
        { threadId: seededPriv.threadId, channelId: ownerPrivateChannel.id },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    const chatRes = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId: seededPriv.threadId, channelId: teamChannel.id, note: 'Team xem giup email nay' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(chatRes.channelId).toBe(teamChannel.id);
    expect(chatRes.link.targetKind).toBe('messenger_message');
    expect(chatRes.link.targetId).toBe(chatRes.messageId);

    // ---- 2. Create Task dual-side ACL ----
    await expect(
      api.execute(
        'mail.cross_app.create_task',
        { threadId: seededPriv.threadId, projectId: ownerPrivateProject.projectId, title: 'Escalate' },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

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

    // Email-derived tasks MUST remain tainted=true with source_ref.type='mail.thread' for AI assignee safety (P03).
    const createdTaskRow = await withAdmin(async (c) => {
      const r = await c.query<{ tainted: boolean; source_ref: { type?: string; id?: string } | null }>(
        `SELECT tainted, source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgA, taskRes.taskId],
      );
      return r.rows[0]!;
    });
    expect(createdTaskRow.tainted).toBe(true);
    expect(createdTaskRow.source_ref?.type).toBe('mail.thread');
    expect(createdTaskRow.source_ref?.id).toBe(seededPriv.threadId);

    // ---- 3. Link CRM Contact/Deal + deterministic AI-off email match with real stageName ----
    const crmMatches = await api.query<MailCrossAppCrmMatchesResult>(
      'mail.cross_app.crm_matches',
      { threadId: seededPriv.threadId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(crmMatches.crmEnabled).toBe(true);
    expect(crmMatches.matches.map((m) => m.partyId)).toEqual([partyA.partyId]);
    expect(crmMatches.matches[0]!.openDeals.map((d) => d.id)).toEqual([dealA.id]);
    expect(crmMatches.matches[0]!.openDeals[0]!.stageName.length).toBeGreaterThan(0);

    await expect(
      api.execute(
        'mail.cross_app.link_crm',
        { threadId: seededPriv.threadId, targetKind: 'crm_party', targetId: partyB.partyId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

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

    // ---- 4. Send Invoice Attachment to Finance (outside-tx SHA-256 + source conflict + idempotency + four-eyes authorship) ----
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
      put: store.put.bind(store),
      get: async () => Buffer.from('<HDon>TAMPERED_BYTES</HDon>', 'utf8'),
      delete: store.delete.bind(store),
    };
    await expect(
      sendMailAttachmentToFinanceInteractive(
        { runtime: api, store: tamperedStore },
        orgA,
        asUser(memberA),
        { attachmentId: attId },
      ),
    ).rejects.toMatchObject({ code: 'MAIL_ATTACHMENT_INTEGRITY_MISMATCH', status: 422 });

    // (c) Non-document file collision (existing source='import' with same SHA-256) MUST fail with 409 FILE_SOURCE_CONFLICT
    //     and NEVER falsely stamp finance_file_id!
    const importKey = fileKey(orgA, importCollisionSha);
    const importGen = await store.put(importKey, importCollisionBytes);
    await api.execute(
      'kernel.file.ingest',
      {
        filename: 'portal-list.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: importCollisionBytes.byteLength,
        sha256: importCollisionSha,
        storageKey: importKey,
        generation: importGen,
        source: 'import',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      sendMailAttachmentToFinanceInteractive({ runtime: api, store }, orgA, asUser(memberA), {
        attachmentId: collidingAttId,
      }),
    ).rejects.toMatchObject({ code: 'FILE_SOURCE_CONFLICT', status: 409 });
    const unstamped = await withAdmin(async (c) => {
      const r = await c.query<{ finance_file_id: string | null }>(
        `SELECT finance_file_id FROM ludy_mail.message_attachment WHERE org_id = $1 AND id = $2`,
        [orgA, collidingAttId],
      );
      return r.rows[0]!.finance_file_id;
    });
    expect(unstamped).toBeNull();

    // (d) Valid handover: spy verifies BlobStore get/put occur strictly BEFORE Runtime.execute,
    //     writes create-only copy at org/<orgId>/<sha256>, preserves created_by = memberA.userId,
    //     and second call is strictly idempotent with ZERO BlobStore I/O (even under same idempotencyKey)!
    const ioTrace: string[] = [];
    const tracedStore: BlobStore = {
      get: async (key, gen, max) => {
        ioTrace.push(`get:${key}`);
        return store.get(key, gen, max);
      },
      put: async (key, bytes) => {
        ioTrace.push(`put:${key}`);
        return store.put(key, bytes);
      },
      delete: store.delete.bind(store),
    };

    const finIdemKey = randomUUID();
    const finRes1 = await sendMailAttachmentToFinanceInteractive(
      { runtime: api, store: tracedStore },
      orgA,
      asUser(memberA),
      { attachmentId: attId, idempotencyKey: finIdemKey },
    );
    expect(finRes1.alreadySent).toBe(false);
    expect(finRes1.tainted).toBe(true);
    expect(finRes1.link.targetKind).toBe('finance_document');
    expect(finRes1.link.targetId).toBe(finRes1.fileId);
    expect(ioTrace).toEqual([`get:${mailKey(orgA, invoiceSha)}`, `put:${fileKey(orgA, invoiceSha)}`]);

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

    ioTrace.length = 0;
    const finRes2 = await sendMailAttachmentToFinanceInteractive(
      { runtime: api, store: tracedStore },
      orgA,
      asUser(memberA),
      { attachmentId: attId, idempotencyKey: finIdemKey },
    );
    expect(finRes2.alreadySent).toBe(true);
    expect(finRes2.fileId).toBe(finRes1.fileId);
    expect(ioTrace).toEqual([]);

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

    expect(privateBoxOrgB.id).toBeTruthy();
  });

  it('revalidates caller mailbox ACL and thread PDPL erasure state on mail.ai.idempotency_replay (#13578)', async () => {
    const replaySharedBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        provider: 'sandbox',
        emailAddress: 'replay-guard@acme.test',
        displayName: 'Replay Guard Shared',
        autoAiTriageEnabled: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: replaySharedBox.id, userId: memberB.userId, role: 'sender' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const aclSeed = await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-acl-1',
      providerThreadId: 'replay-acl-thread-1',
      fromAddress: 'alice@partner.test',
      fromName: 'Alice Partner',
      subject: 'Hop dong dich vu quy 2',
      bodyText: 'Chao team, ben em gui de xuat hop dong dich vu quy 2.',
    });

    const eraseSeed = await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-erase-1',
      providerThreadId: 'replay-erase-thread-1',
      fromAddress: 'bob@partner.test',
      fromName: 'Bob Partner',
      subject: 'Thong tin ca nhan can bao mat',
      bodyText: 'So dien thoai va thong tin ca nhan cua Bob.',
    });

    const summaryRedactSeed = await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-sumredact-1',
      providerThreadId: 'replay-sumredact-thread-1',
      fromAddress: 'carol@partner.test',
      fromName: 'Carol Partner',
      subject: 'Trao doi du an moi',
      bodyText: 'Carol trao doi tien do du an.',
    });

    let sumCalls = 0;
    let draftCalls = 0;
    const budget = new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 });
    const mockAiPort: Pick<MailAiPort, 'summarizeThread' | 'draftReply'> = {
      summarizeThread: async (input) => {
        sumCalls += 1;
        return summarizeMailThread(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              summary: `Tom tat: ${input.threadSubject}`,
              bullets: ['Diem chinh 1'],
              keyDecisions: [],
              openQuestions: [],
              nextSteps: ['Phan hoi doi tac'],
            },
            usage: { inputTokens: 60, outputTokens: 30 },
          }),
        });
      },
      draftReply: async (input) => {
        draftCalls += 1;
        return draftMailReply(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              subject: `Re: ${input.threadSubject}`,
              bodyText: 'Chao anh chi, ben em da tiep nhan thong tin.',
              cautionNote: null,
            },
            usage: { inputTokens: 70, outputTokens: 35 },
          }),
        });
      },
    };

    const depsForMemberB = () => ({
      runtime: api,
      aiPort: mockAiPort,
      aiEnabled: true,
      meter: memberMeter(api, asUser(memberB), {}),
      budget,
    });

    const aclSumKey = randomUUID();
    const aclDraftKey = randomUUID();

    // 1. Seed cached summary and draft idempotency keys for memberB, and confirm healthy replays spend 0 LLM calls.
    const aclSum1 = await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: aclSeed.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: aclSumKey,
    });
    const aclDraft1 = await draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: aclSeed.threadId,
      language: 'vi',
      tone: 'professional',
      replyAll: false,
      idempotencyKey: aclDraftKey,
    });
    expect(sumCalls).toBe(1);
    expect(draftCalls).toBe(1);

    // Background mail.ai.triage_apply completing between summarize and retry must preserve ai_updated_at
    // so an unchanged summarize_thread idempotency replay still hits with 0 extra LLM calls.
    await workerRuntime.execute(
      'mail.ai.triage_apply',
      {
        mailboxId: replaySharedBox.id,
        threadId: aclSeed.threadId,
        priority: 'action_needed',
        category: 'customer',
        intent: 'quote_request',
        reason: 'Customer contract proposal',
        actionItems: [],
        invoiceAttachmentNames: [],
        mode: 'deterministic',
      },
      { actor: SYSTEM_SYNC, orgId: orgA },
    );

    const aclSumReplay = await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: aclSeed.threadId.toUpperCase(),
      language: 'vi',
      persist: true,
      idempotencyKey: aclSumKey,
    });
    const aclDraftReplay = await draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: aclSeed.threadId.toUpperCase(),
      language: 'vi',
      tone: 'professional',
      replyAll: false,
      idempotencyKey: aclDraftKey,
    });
    expect(aclSumReplay.summary).toBe(aclSum1.summary);
    expect(aclDraftReplay.draft.message.id).toBe(aclDraft1.draft.message.id);
    expect(sumCalls).toBe(1);
    expect(draftCalls).toBe(1);

    // 2. Downgrading memberB from sender to viewer MUST block cached write replays with 403 FORBIDDEN (0 LLM calls).
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: replaySharedBox.id, userId: memberB.userId, role: 'viewer' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: aclSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: aclSumKey,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: aclSeed.threadId,
        language: 'vi',
        tone: 'professional',
        replyAll: false,
        idempotencyKey: aclDraftKey,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(sumCalls).toBe(1);
    expect(draftCalls).toBe(1);

    // 3. Removing memberB from the shared mailbox MUST fail closed with 404 MAIL_THREAD_NOT_FOUND (0 LLM calls).
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: replaySharedBox.id, userId: memberB.userId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: aclSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: aclSumKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });
    await expect(
      draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: aclSeed.threadId,
        language: 'vi',
        tone: 'professional',
        replyAll: false,
        idempotencyKey: aclDraftKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND', status: 404 });
    expect(sumCalls).toBe(1);
    expect(draftCalls).toBe(1);

    // 4. Restore sender access and verify PDPL message erasure invalidates both summary and draft replays (409 MAIL_THREAD_CHANGED).
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: replaySharedBox.id, userId: memberB.userId, role: 'sender' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const eraseSumKey = randomUUID();
    const eraseDraftKey = randomUUID();
    await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: eraseSeed.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: eraseSumKey,
    });
    await draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: eraseSeed.threadId,
      language: 'vi',
      tone: 'professional',
      replyAll: false,
      idempotencyKey: eraseDraftKey,
    });
    expect(sumCalls).toBe(2);
    expect(draftCalls).toBe(2);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message
            SET pii_erased_at = pg_catalog.now(),
                body_text = '[đã xóa]',
                updated_at = pg_catalog.now()
          WHERE org_id = $1 AND id = $2`,
        [orgA, eraseSeed.messageId],
      );
    });

    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: eraseSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: eraseSumKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    await expect(
      draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: eraseSeed.threadId,
        language: 'vi',
        tone: 'professional',
        replyAll: false,
        idempotencyKey: eraseDraftKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    expect(sumCalls).toBe(2);
    expect(draftCalls).toBe(2);

    // 5. Thread-level ai_summary PDPL redaction alone MUST invalidate summary replay (409 MAIL_THREAD_CHANGED),
    // even if a later re-summarization overwrites ai_summary with unredacted text.
    const sumRedactKey = randomUUID();
    await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: summaryRedactSeed.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: sumRedactKey,
    });
    expect(sumCalls).toBe(3);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.thread
            SET ai_summary = '[đã xóa]',
                updated_at = pg_catalog.now()
          WHERE org_id = $1 AND id = $2`,
        [orgA, summaryRedactSeed.threadId],
      );
    });

    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: summaryRedactSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: sumRedactKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    expect(sumCalls).toBe(3);

    // Overwrite ai_summary cleanly via a fresh summarize call; the pre-erasure key must stay invalidated.
    await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: summaryRedactSeed.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: randomUUID(),
    });
    expect(sumCalls).toBe(4);
    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: summaryRedactSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: sumRedactKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    expect(sumCalls).toBe(4);

    // 5b. Erased source message later hard-deleted by sync MUST still invalidate replay (409 MAIL_THREAD_CHANGED).
    const delSeed1 = await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-del-1',
      providerThreadId: 'replay-del-thread-1',
      fromAddress: 'dave@partner.test',
      fromName: 'Dave Partner',
      subject: 'Bao gia du an X',
      bodyText: 'Thong tin ca nhan cua Dave can xoa.',
    });
    await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-del-2',
      providerThreadId: 'replay-del-thread-1',
      fromAddress: 'ops@partner.test',
      fromName: 'Ops Partner',
      subject: 'Re: Bao gia du an X',
      bodyText: 'Tiep tuc trao doi tien do.',
    });
    const delAfterEraseKey = randomUUID();
    await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: delSeed1.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: delAfterEraseKey,
    });
    expect(sumCalls).toBe(5);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message SET pii_erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
        [orgA, delSeed1.messageId],
      );
      await c.query(`DELETE FROM ludy_mail.message WHERE org_id = $1 AND id = $2`, [orgA, delSeed1.messageId]);
    });
    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: delSeed1.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: delAfterEraseKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    expect(sumCalls).toBe(5);

    // 5c. A second PDPL redaction on an already-partially-redacted attachment filename MUST invalidate replay.
    const attSeed = await seedInboundMessage({
      orgId: orgA,
      mailboxId: replaySharedBox.id,
      providerMessageId: 'replay-att-1',
      providerThreadId: 'replay-att-thread-1',
      fromAddress: 'finance@partner.test',
      fromName: 'Finance Partner',
      subject: 'Hop dong dinh kem',
      bodyText: 'Gui file hop dong dinh kem.',
      attachments: [
        {
          filename: 'contract_[đã xóa]_Bob.pdf',
          contentType: 'application/pdf',
          bytes: Buffer.from('%PDF-1.4 contract', 'utf8'),
        },
      ],
    });
    const attRedactKey = randomUUID();
    await summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
      threadId: attSeed.threadId,
      language: 'vi',
      persist: true,
      idempotencyKey: attRedactKey,
    });
    expect(sumCalls).toBe(6);

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message_attachment
            SET filename = 'contract_[đã xóa]_[đã xóa].pdf'
          WHERE org_id = $1 AND id = $2`,
        [orgA, attSeed.attachmentIds[0]!],
      );
    });
    await expect(
      summarizeMailThreadInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: attSeed.threadId,
        language: 'vi',
        persist: true,
        idempotencyKey: attRedactKey,
      }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_CHANGED', status: 409 });
    expect(sumCalls).toBe(6);

    // 6. Disconnecting the mailbox MUST reject cached draft_reply replay with 409 MAILBOX_INACTIVE (0 LLM calls).
    await api.execute(
      'mail.mailbox.disconnect',
      { mailboxId: replaySharedBox.id },
      { actor: asMfa(ownerA), orgId: orgA },
    );
    await expect(
      draftMailReplyInteractive(depsForMemberB(), orgA, asUser(memberB), {
        threadId: aclSeed.threadId,
        language: 'vi',
        tone: 'professional',
        replyAll: false,
        idempotencyKey: aclDraftKey,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_INACTIVE', status: 409 });
    expect(draftCalls).toBe(2);
  });

  it('enforces fail-closed private/DM channel membership, non-user 403, and cross-org isolation on messenger.message.channels and mail.thread.links (#13648)', async () => {
    const seeded = await seedInboundMessage({
      orgId: orgA,
      mailboxId: sharedBoxA.id,
      providerMessageId: 'inv-chatlink-13648',
      providerThreadId: 'inv-thread-chatlink-13648',
      fromAddress: 'vip@buyer.test',
      fromName: 'VIP Buyer',
      subject: 'Private escalation link check',
      bodyText: 'Check channel privacy across shared mailbox readers.',
    });

    const publicChan = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: 'Inv Public Escalation' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const privateChan = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'private', name: 'Inv Exec Private' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const ownerMemberADm = await api.execute<{ id: string }>(
      'messenger.dm.open',
      { peerUserId: memberA.userId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const fwdPublic = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId: seeded.threadId, channelId: publicChan.id, note: 'Public forward' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const fwdPrivate = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId: seeded.threadId, channelId: privateChan.id, note: 'Private forward' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const fwdDm = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId: seeded.threadId, channelId: ownerMemberADm.id, note: 'DM forward' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const byTarget = (links: MailThreadLinkView[]) => new Map(links.map((l) => [l.targetId, l]));

    // 1. Non-member of privateChan & owner-memberA DM (both memberB and viewerA) must NEVER learn private/DM channelIds.
    for (const nonMember of [memberB, viewerA]) {
      const links = byTarget(
        await api.query<MailThreadLinkView[]>(
          'mail.thread.links',
          { threadId: seeded.threadId },
          { actor: asUser(nonMember), orgId: orgA },
        ),
      );
      expect(links.get(fwdPublic.messageId)?.channelId).toBe(publicChan.id);
      expect(links.get(fwdPrivate.messageId)?.channelId).toBeNull();
      expect(links.get(fwdPrivate.messageId)?.parentMessageId).toBeNull();
      expect(links.get(fwdDm.messageId)?.channelId).toBeNull();
      expect(links.get(fwdDm.messageId)?.parentMessageId).toBeNull();
    }

    // 2. Granting and revoking private channel membership dynamically toggles resolution without stale leaks.
    await api.execute(
      'messenger.member.add',
      { channelId: privateChan.id, userId: memberB.userId, role: 'member' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const linksAfterAdd = byTarget(
      await api.query<MailThreadLinkView[]>(
        'mail.thread.links',
        { threadId: seeded.threadId },
        { actor: asUser(memberB), orgId: orgA },
      ),
    );
    expect(linksAfterAdd.get(fwdPrivate.messageId)?.channelId).toBe(privateChan.id);
    expect(linksAfterAdd.get(fwdDm.messageId)?.channelId).toBeNull();

    await api.execute(
      'messenger.member.remove',
      { channelId: privateChan.id, userId: memberB.userId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const linksAfterRemove = byTarget(
      await api.query<MailThreadLinkView[]>(
        'mail.thread.links',
        { threadId: seeded.threadId },
        { actor: asUser(memberB), orgId: orgA },
      ),
    );
    expect(linksAfterRemove.get(fwdPrivate.messageId)?.channelId).toBeNull();

    // 3. Direct messenger.message.channels refuses system & agent actors, isolates orgs, and filters non-members.
    const allChatMsgIds = [fwdPublic.messageId, fwdPrivate.messageId, fwdDm.messageId];
    await expect(
      workerRuntime.query<MessengerMessageChannelRef[]>(
        'messenger.message.channels',
        { messageIds: allChatMsgIds },
        { actor: SYSTEM_SYNC, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const fakeAgent: AgentActor = { type: 'agent', agentId: randomUUID(), runId: randomUUID() };
    await expect(
      workerRuntime.query<MessengerMessageChannelRef[]>(
        'messenger.message.channels',
        { messageIds: allChatMsgIds },
        { actor: fakeAgent, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const crossOrgRefs = await api.query<MessengerMessageChannelRef[]>(
      'messenger.message.channels',
      { messageIds: allChatMsgIds },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(crossOrgRefs).toEqual([]);

    const memberBRefs = await api.query<MessengerMessageChannelRef[]>(
      'messenger.message.channels',
      { messageIds: allChatMsgIds },
      { actor: asUser(memberB), orgId: orgA },
    );
    expect(memberBRefs.map((r) => r.messageId)).toEqual([fwdPublic.messageId]);
  });
});
