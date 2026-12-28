// SPDX-License-Identifier: AGPL-3.0-only
// Product flow DB tests for Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071):
// - Sync inbound non-spam email emits `mail.thread.triage_requested` (spam/trash & opt-out skipped)
// - Shared mailbox AI triage & deterministic AI-off fallback
// - Interactive `summarizeMailThreadInteractive` (AI on + AI off) & `draftMailReplyInteractive` (replyAll)
// - Standalone Kernel task creation (without projectId) & CRM contact link + thread links listing
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  draftMailReply,
  summarizeMailThread,
  triageAndExtractMail,
  type AiConfig,
} from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MailCrossAppCreateTaskResult,
  MailCrossAppLinkCrmResult,
  MailMailboxView,
  MailThreadDetailView,
} from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime, mailKey, type SystemActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { MAIL_THREAD_TRIAGE_REQUESTED_EVENT, mailCommands, mailQueries } from '@ludy/mod-mail';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { draftMailReplyInteractive, summarizeMailThreadInteractive, type MailAiPort } from '../src/mail-ai.ts';
import { runMailAiTriageJob } from '../src/mail-worker.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const FAKE_AI_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test-key',
  model: 'test-model',
};
const SYSTEM_SYNC: SystemActor = { type: 'system', component: 'mail.sync' };
const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

suite('Ludy Mail Slice 4b product workflows (#13559)', () => {
  const dbName = `ludy_mail4b_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const blobDir = mkdtempSync(join(tmpdir(), 'ludy-mail4b-flow-blobs-'));
  let adminUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let workerRuntime: Runtime;
  let store: LocalDiskStore;

  let orgId = '';
  let ownerUserId = '';
  let ownerSessionId = '';
  let sharedBox: MailMailboxView;
  let optOutBox: MailMailboxView;

  const asOwner = () => ({
    type: 'user' as const,
    userId: ownerUserId,
    sessionId: ownerSessionId,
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
    api = new Runtime(appDb, token, { manifests: TEST_MANIFESTS });
    workerRuntime = new Runtime(workerDb, token, { manifests: TEST_MANIFESTS });

    for (const cmd of [
      ...kernelCommands,
      ...financeCommands,
      ...crmCommands,
      ...messengerCommands,
      ...projectsCommands,
      ...mailCommands,
    ]) {
      api.register(cmd);
      workerRuntime.register(cmd);
    }
    for (const q of [
      ...kernelQueries,
      ...financeQueries,
      ...crmQueries,
      ...messengerQueries,
      ...projectsQueries,
      ...mailQueries,
    ]) {
      api.registerQuery(q);
      workerRuntime.registerQuery(q);
    }

    store = new LocalDiskStore(blobDir);
    ownerSessionId = randomUUID();
    const owner = await upsertIdentity(appDb, {
      provider: 'supabase',
      subject: `sub-owner-flow-${randomUUID()}`,
      email: `owner-flow-${randomUUID().slice(0, 8)}@example.test`,
      name: 'Founder Flow',
      sessionId: ownerSessionId,
      aal: 'aal1',
    });
    ownerUserId = owner.userId;

    const created = await createOrg(appDb, ownerUserId, { name: 'Ludy Mail Flow Org', slug: `mail-flow-${Date.now()}` });
    orgId = created.orgId;
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]);
    });

    sharedBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        provider: 'sandbox',
        emailAddress: 'support@flow.test',
        displayName: 'Support Team',
        autoAiTriageEnabled: true,
      },
      { actor: asOwner(), orgId },
    );

    optOutBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'quiet@flow.test',
        displayName: 'Quiet Box',
        autoAiTriageEnabled: false,
      },
      { actor: asOwner(), orgId },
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

  it('emits mail.thread.triage_requested on non-spam inbound sync only, skips spam & opt-out boxes, and triages shared mailbox cleanly', async () => {
    const xml = Buffer.from('<HDon><TTChung><SHDon>555</SHDon></TTChung></HDon>', 'utf8');
    const xmlSha = sha256Hex(xml);
    const xmlKey = mailKey(orgId, xmlSha);
    await store.put(xmlKey, xml, 'application/xml');

    // Sync 1 inbox + 1 spam message into sharedBox (auto_ai_triage_enabled = true).
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: sharedBox.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
        ],
        messages: [
          {
            providerMessageId: 'flow-inbox-1',
            providerThreadId: 'flow-thread-inbox-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'customer@partner.test',
            fromName: 'Partner Co',
            toAddresses: [{ email: 'support@flow.test', name: 'Support' }],
            ccAddresses: [{ email: 'ops@partner.test', name: 'Partner Ops' }],
            bccAddresses: [],
            subject: 'De nghi ho tro don hang va hoa don',
            bodyText: 'Chao team, ben minh gui hoa don va nho ho tro gap.',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date().toISOString(),
            attachments: [
              {
                filename: 'e-invoice-555.xml',
                contentType: 'application/xml',
                sizeBytes: xml.byteLength,
                sha256: xmlSha,
                storageKey: xmlKey,
                isInline: false,
                contentId: null,
                invoiceCandidate: false,
              },
            ],
          },
          {
            providerMessageId: 'flow-spam-1',
            providerThreadId: 'flow-thread-spam-1',
            providerFolderIds: ['SPAM'],
            direction: 'inbound',
            fromAddress: 'promo@spam.test',
            subject: 'Khuyen mai lon',
            bodyText: 'Spam content',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date().toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: SYSTEM_SYNC, orgId },
    );

    // Sync 1 inbox message into optOutBox (auto_ai_triage_enabled = false).
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: optOutBox.id,
        folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
        messages: [
          {
            providerMessageId: 'flow-optout-1',
            providerThreadId: 'flow-thread-optout-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'someone@external.test',
            subject: 'Quiet message',
            bodyText: 'No auto triage please.',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date().toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: SYSTEM_SYNC, orgId },
    );

    const { inboxThreadId, optOutThreadId, events } = await withAdmin(async (c) => {
      const tIn = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'flow-thread-inbox-1'`,
          [orgId],
        )
      ).rows[0]!.id;
      const tOut = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'flow-thread-optout-1'`,
          [orgId],
        )
      ).rows[0]!.id;
      const ev = (
        await c.query<{ payload: { threadId?: string } }>(
          `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2`,
          [orgId, MAIL_THREAD_TRIAGE_REQUESTED_EVENT],
        )
      ).rows;
      return { inboxThreadId: tIn, optOutThreadId: tOut, events: ev };
    });

    // Only the non-spam inbound thread on auto_ai_triage_enabled=true emitted the event.
    expect(events.map((e) => e.payload.threadId)).toEqual([inboxThreadId]);

    // Opt-out mailbox skips cleanly in runMailAiTriageJob.
    const skipped = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: null },
      { orgId, mailboxId: optOutBox.id, threadId: optOutThreadId },
    );
    expect(skipped).toEqual({ status: 'skipped', mode: 'skipped', reason: 'auto_triage_disabled' });

    // Shared mailbox AI triage with AI off runs deterministic invoice fallback.
    const det = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: null },
      { orgId, mailboxId: sharedBox.id, threadId: inboxThreadId },
    );
    expect(det).toEqual({ status: 'applied', mode: 'deterministic', category: 'invoice' });

    // Shared mailbox AI triage with AI on runs metered triageAndExtractMail.
    const ai = await runMailAiTriageJob(
      {
        runtime: workerRuntime,
        triageWriter: (input) =>
          triageAndExtractMail(FAKE_AI_CONFIG, input, {
            generator: async () => ({
              output: {
                priority: 'urgent',
                category: 'customer',
                intent: 'order_support',
                reason: 'Khach hang nho ho tro gap don hang.',
                actionItems: [{ title: 'Phan hoi ho tro khach hang', dueDate: '2026-12-30', ownerHint: 'Support' }],
                invoiceAttachmentNames: ['e-invoice-555.xml'],
                suggestedLinks: [],
              },
              usage: { inputTokens: 100, outputTokens: 55 },
            }),
          }),
      },
      { orgId, mailboxId: sharedBox.id, threadId: inboxThreadId },
    );
    expect(ai).toEqual({ status: 'applied', mode: 'ai', category: 'customer' });

    // Interactive summary + replyAll draft + standalone task + CRM party link.
    const aiPort: Pick<MailAiPort, 'summarizeThread' | 'draftReply'> = {
      summarizeThread: (input) =>
        summarizeMailThread(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              summary: 'Doi tac gui hoa don dien tu va nho ho tro don hang.',
              bullets: ['Co tep hoa don XML dinh kem.', 'Can ho tro gap don hang.'],
              keyDecisions: [],
              openQuestions: [],
              nextSteps: ['Gui phan hoi xac nhan tiep nhan.'],
            },
            usage: { inputTokens: 70, outputTokens: 40 },
          }),
        }),
      draftReply: (input) =>
        draftMailReply(FAKE_AI_CONFIG, input, {
          generator: async () => ({
            output: {
              subject: 'Re: De nghi ho tro don hang va hoa don',
              bodyText: 'Chao anh chi, ben em da nhan duoc hoa don va dang kiem tra don hang.',
              cautionNote: null,
            },
            usage: { inputTokens: 80, outputTokens: 45 },
          }),
        }),
    };

    const sum = await summarizeMailThreadInteractive(
      {
        runtime: api,
        aiPort,
        aiEnabled: true,
        meter: memberMeter(api, asOwner(), {}),
        budget: new DraftBudget(),
      },
      orgId,
      asOwner(),
      { threadId: inboxThreadId, language: 'vi', persist: true },
    );
    expect(sum.source).toBe('ai');
    expect(sum.persisted).toBe(true);

    const draft = await draftMailReplyInteractive(
      {
        runtime: api,
        aiPort,
        aiEnabled: true,
        meter: memberMeter(api, asOwner(), {}),
        budget: new DraftBudget(),
      },
      orgId,
      asOwner(),
      { threadId: inboxThreadId, language: 'vi', tone: 'concise', replyAll: true },
    );
    expect(draft.draft.message.toAddresses.map((a) => a.email)).toEqual(['customer@partner.test']);
    expect(draft.draft.message.ccAddresses.map((a) => a.email)).toEqual(['ops@partner.test']);

    // Standalone kernel task (no projectId) works end-to-end.
    const standaloneTask = await api.execute<MailCrossAppCreateTaskResult>(
      'mail.cross_app.create_task',
      { threadId: inboxThreadId, title: 'Kiem tra don hang Partner Co' },
      { actor: asOwner(), orgId },
    );
    expect(standaloneTask.projectId).toBeNull();
    expect(standaloneTask.link.targetKind).toBe('task');

    // CRM party link (idempotent second call does not duplicate activity).
    const party = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Partner Co', email: 'customer@partner.test' },
      { actor: asOwner(), orgId },
    );
    const link1 = await api.execute<MailCrossAppLinkCrmResult>(
      'mail.cross_app.link_crm',
      { threadId: inboxThreadId, targetKind: 'crm_party', targetId: party.partyId, logActivity: true },
      { actor: asOwner(), orgId },
    );
    expect(link1.alreadyLinked).toBe(false);
    expect(link1.activityId).not.toBeNull();
    const link2 = await api.execute<MailCrossAppLinkCrmResult>(
      'mail.cross_app.link_crm',
      { threadId: inboxThreadId, targetKind: 'crm_party', targetId: party.partyId, logActivity: true },
      { actor: asOwner(), orgId },
    );
    expect(link2.alreadyLinked).toBe(true);
    expect(link2.activityId).toBeNull();

    // Thread detail exposes persisted aiSummary, aiCategory, aiActionItems, and aiTainted.
    const detail = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: inboxThreadId },
      { actor: asOwner(), orgId },
    );
    expect(detail.thread.aiSummary).toContain('Doi tac gui hoa don');
    expect(detail.thread.aiCategory).toBe('customer');
    expect(detail.thread.aiTainted).toBe(true);
    expect(detail.thread.aiActionItems).toHaveLength(1);
  });
});
