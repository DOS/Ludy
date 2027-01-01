// SPDX-License-Identifier: AGPL-3.0-only
// Product flow DB tests for Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071):
// - Sync inbound non-spam email emits `mail.thread.triage_requested` (spam/trash & opt-out skipped)
// - Shared mailbox AI triage & deterministic AI-off fallback
// - Interactive `summarizeMailThreadInteractive` (AI on + AI off) & `draftMailReplyInteractive` (replyAll)
//   sharing a single DraftBudget to verify lock release across calls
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
  MailCrossAppCrmMatchesResult,
  MailCrossAppForwardToChatResult,
  MailCrossAppLinkCrmResult,
  MailMailboxView,
  MailThreadDetailView,
  MailThreadLinkView,
} from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime, mailKey, type QueryContext, type SystemActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { MAIL_THREAD_TRIAGE_REQUESTED_EVENT, mailCommands, mailQueries } from '@ludy/mod-mail';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { draftMailReplyInteractive, summarizeMailThreadInteractive, type MailAiPort } from '../src/mail-ai.ts';
import { runMailAiTriageJob } from '../src/mail-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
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
const JWT_ISSUER = 'ludy-mail4b-flow';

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

    ownerSessionId = randomUUID();
    ownerUserId = await upsertIdentity(appDb, {
      issuer: JWT_ISSUER,
      subject: `sub-owner-flow-${randomUUID()}`,
      email: `owner-flow-${randomUUID().slice(0, 8)}@mail4b.test`,
      name: 'Founder Flow',
    });

    const created = await createOrg(api, asOwner(), 'Ludy Mail Flow Org');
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
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('emits mail.thread.triage_requested on non-spam inbound sync only, skips spam & opt-out boxes, and triages shared mailbox cleanly', async () => {
    const xml = Buffer.from('<HDon><TTChung><SHDon>555</SHDon></TTChung></HDon>', 'utf8');
    const xmlSha = sha256Hex(xml);
    const xmlKey = mailKey(orgId, xmlSha);
    await store.put(xmlKey, xml);

    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: sharedBox.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
          { providerFolderId: 'FILED', name: 'Khách hàng', kind: 'custom', sortOrder: 100 },
        ],
        messages: [
          {
            // Filed long ago in the user's own folder: synced, but not worth AI budget (#13844).
            providerMessageId: 'flow-filed-old-1',
            providerThreadId: 'flow-thread-filed-old-1',
            providerFolderIds: ['FILED'],
            direction: 'inbound',
            fromAddress: 'old@partner.test',
            subject: 'Bao gia nam ngoai',
            bodyText: 'Old filed email.',
            isRead: true,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(),
            attachments: [],
          },
          {
            providerMessageId: 'flow-filed-new-1',
            providerThreadId: 'flow-thread-filed-new-1',
            providerFolderIds: ['FILED'],
            direction: 'inbound',
            fromAddress: 'new@partner.test',
            subject: 'Bao gia moi',
            bodyText: 'New filed email.',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date().toISOString(),
            attachments: [],
          },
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

    const { inboxThreadId, filedThreadId, optOutThreadId, events } = await withAdmin(async (c) => {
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
      const tFiled = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'flow-thread-filed-new-1'`,
          [orgId],
        )
      ).rows[0]!.id;
      const ev = (
        await c.query<{ payload: { threadId?: string } }>(
          `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2`,
          [orgId, MAIL_THREAD_TRIAGE_REQUESTED_EVENT],
        )
      ).rows;
      return { inboxThreadId: tIn, filedThreadId: tFiled, optOutThreadId: tOut, events: ev };
    });

    expect(events.map((e) => e.payload.threadId).sort()).toEqual([inboxThreadId, filedThreadId].sort());

    const skipped = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: null },
      { orgId, mailboxId: optOutBox.id, threadId: optOutThreadId },
    );
    expect(skipped).toEqual({ status: 'skipped', mode: 'skipped', reason: 'auto_triage_disabled' });

    const det = await runMailAiTriageJob(
      { runtime: workerRuntime, triageWriter: null },
      { orgId, mailboxId: sharedBox.id, threadId: inboxThreadId },
    );
    expect(det).toEqual({ status: 'applied', mode: 'deterministic', category: 'invoice' });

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

    const sharedBudget = new DraftBudget();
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
        budget: sharedBudget,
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
        budget: sharedBudget,
      },
      orgId,
      asOwner(),
      { threadId: inboxThreadId, language: 'vi', tone: 'concise', replyAll: true },
    );
    expect(draft.aiState).toBe('used');
    expect(draft.draft.message.toAddresses.map((a) => a.email)).toEqual(['customer@partner.test']);
    expect(draft.draft.message.ccAddresses.map((a) => a.email)).toEqual(['ops@partner.test']);

    const standaloneTask = await api.execute<MailCrossAppCreateTaskResult>(
      'mail.cross_app.create_task',
      { threadId: inboxThreadId, title: 'Kiem tra don hang Partner Co' },
      { actor: asOwner(), orgId },
    );
    expect(standaloneTask.projectId).toBeNull();
    expect(standaloneTask.link.targetKind).toBe('task');
    // Saved cross-app references must stay org-slug-independent so org renames do not break links (#14031).
    const taskRow = await withAdmin(async (c) =>
      (
        await c.query<{ description: string }>(
          `SELECT description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
          [orgId, standaloneTask.taskId],
        )
      ).rows[0],
    );
    expect(taskRow?.description).toContain(`Nguồn email: /mail?mailbox=${standaloneTask.link.mailboxId}&thread=${inboxThreadId}`);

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
    const activityRow = await withAdmin(async (c) =>
      (
        await c.query<{ summary: string }>(
          `SELECT summary FROM ludy_crm.activity_log WHERE org_id = $1 AND id = $2`,
          [orgId, link1.activityId],
        )
      ).rows[0],
    );
    expect(activityRow?.summary).toContain(`Liên kết từ Ludy Mail: /mail?mailbox=${link1.link.mailboxId}&thread=${inboxThreadId}`);
    const link2 = await api.execute<MailCrossAppLinkCrmResult>(
      'mail.cross_app.link_crm',
      { threadId: inboxThreadId, targetKind: 'crm_party', targetId: party.partyId, logActivity: true },
      { actor: asOwner(), orgId },
    );
    expect(link2.alreadyLinked).toBe(true);
    expect(link2.activityId).toBeNull();

    const detail = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: inboxThreadId },
      { actor: asOwner(), orgId },
    );
    expect(detail.thread.aiSummary).toContain('Doi tac gui hoa don');
    expect(detail.thread.aiCategory).toBe('customer');
    expect(detail.thread.aiTainted).toBe(true);
  });

  it("offers the company's open deals when its employee writes, reads Reply-To, batches deal lookup and skips erased duplicates (#13958, #13960)", async () => {
    const createParty = async (input: Record<string, unknown>) =>
      (await api.execute<{ partyId: string }>('kernel.party.create', input, { actor: asOwner(), orgId })).partyId;
    const createDeal = async (partyId: string, title: string) =>
      api.execute<{ id: string; version: number }>('crm.deal.create', { partyId, title, amount: '1000000', expectedClose: null }, { actor: asOwner(), orgId });

    const company = await createParty({ kind: 'organization', name: 'An Phat JSC' });
    const companyDuplicate = await createParty({ kind: 'organization', name: 'An Phat (nhap)' });
    const employee = await createParty({ kind: 'person', name: 'Chi Hoa', email: 'Hoa@anphat.test' });
    const colleague = await createParty({ kind: 'person', name: 'Anh Binh', email: 'binh@anphat.test' });
    const formCustomer = await createParty({ kind: 'person', name: 'Khach Web', email: 'web@customer.test' });
    const kept = await createParty({ kind: 'person', name: 'Lan Moi', email: 'lan@new.test' });
    const duplicate = await createParty({ kind: 'person', name: 'Lan Cu', email: 'lan@old.test' });
    const erasedDuplicate = await createParty({ kind: 'person', name: 'Lan Da Xoa', email: 'lan.erased@old.test' });
    const erased = await createParty({ kind: 'person', name: 'Da Xoa', email: 'erased@anphat.test' });
    const companyDeal = (await createDeal(company, 'Hop dong An Phat')).id;
    const companyWonDeal = await createDeal(company, 'Hop dong da chot');
    const companyDuplicateDeal = (await createDeal(companyDuplicate, 'Bao gia An Phat')).id;
    const keptDeal = (await createDeal(kept, 'Don hang moi')).id;
    const duplicateDeal = (await createDeal(duplicate, 'Don hang cu')).id;
    const erasedDuplicateDeal = (await createDeal(erasedDuplicate, 'Don hang da xoa')).id;

    const stages = await api.query<Array<{ id: string; kind: string }>>('crm.stage.list', {}, { actor: asOwner(), orgId });
    const wonStageId = stages.find((s) => s.kind === 'won')?.id;
    expect(wonStageId).toBeTruthy();
    await api.execute(
      'crm.deal.move',
      { dealId: companyWonDeal.id, version: companyWonDeal.version, stageId: wonStageId },
      { actor: asOwner(), orgId },
    );

    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.party SET company_id = $2 WHERE org_id = $1 AND id = ANY($3::uuid[])`, [
        orgId,
        company,
        [employee, colleague],
      ]);
      await c.query(`UPDATE ludy_kernel.party SET duplicate_of = $2 WHERE org_id = $1 AND id = ANY($3::uuid[])`, [
        orgId,
        kept,
        [duplicate, erasedDuplicate],
      ]);
      await c.query(`UPDATE ludy_kernel.party SET duplicate_of = $2 WHERE org_id = $1 AND id = $3`, [orgId, company, companyDuplicate]);
      await c.query(`UPDATE ludy_kernel.party SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = ANY($2::uuid[])`, [
        orgId,
        [erased, erasedDuplicate],
      ]);
    });

    const message = (key: string, fromAddress: string, extra: Record<string, unknown> = {}) => ({
      providerMessageId: `flow-crm-${key}`,
      providerThreadId: `flow-thread-crm-${key}`,
      providerFolderIds: ['INBOX'],
      direction: 'inbound' as const,
      fromAddress,
      toAddresses: [{ email: 'support@flow.test', name: null }],
      subject: 'Hoi ve don hang',
      bodyText: 'Nho ho tro.',
      sentAt: '2026-12-30T03:00:00.000Z',
      ...extra,
    });
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: sharedBox.id,
        folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
        messages: [
          message('company', 'hoa@anphat.test', {
            ccAddresses: [
              { email: 'binh@anphat.test', name: null },
              { email: 'erased@anphat.test', name: null },
            ],
          }),
          message('form', 'noreply@forms.test', { replyToAddresses: [{ email: 'web@customer.test', name: null }] }),
          message('merged', 'lan@old.test'),
          message('kept', 'lan@new.test'),
          message('erased-dup', 'lan.erased@old.test'),
        ],
      },
      { actor: SYSTEM_SYNC, orgId },
    );

    const dealQueryCalls: string[] = [];
    const spyCrmQueries = crmQueries.map((q) => {
      if (q.name === 'crm.party.open_deals' || q.name === 'crm.party.deals' || q.name === 'crm.stage.list') {
        return {
          ...q,
          handler: (ctx: QueryContext, input: unknown) => {
            dealQueryCalls.push(q.name);
            return (q.handler as (c: QueryContext, i: unknown) => Promise<unknown>)(ctx, input);
          },
        };
      }
      return q;
    });
    const spyApi = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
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
        ...spyCrmQueries,
        ...messengerQueries,
        ...projectsQueries,
        ...mailQueries,
      ],
    });

    const threadIdOf = (key: string) =>
      withAdmin(async (c) => {
        const { rows } = await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = $2`,
          [orgId, `flow-thread-crm-${key}`],
        );
        return rows[0]!.id;
      });
    const rawMatchesOf = (key: string) =>
      threadIdOf(key).then((threadId) =>
        spyApi.query<MailCrossAppCrmMatchesResult>('mail.cross_app.crm_matches', { threadId }, { actor: asOwner(), orgId }),
      );
    const matchesOf = async (key: string) => {
      const res = await rawMatchesOf(key);
      return res.matches.map((m) => ({ partyId: m.partyId, deals: m.openDeals.map((d) => d.id) }));
    };

    const companyRes = await rawMatchesOf('company');
    expect(dealQueryCalls).toEqual(['crm.party.open_deals']);
    expect(companyRes.matches.map((m) => ({
      partyId: m.partyId,
      deals: m.openDeals.map((d) => d.id),
      via: m.matchedViaContactNames,
    }))).toEqual([
      { partyId: colleague, deals: [], via: undefined },
      { partyId: employee, deals: [], via: undefined },
      { partyId: company, deals: [companyDeal, companyDuplicateDeal], via: ['Anh Binh', 'Chi Hoa'] },
    ]);
    expect(await matchesOf('form')).toEqual([{ partyId: formCustomer, deals: [] }]);
    // Whichever non-erased address wrote, the kept contact shows the deals of kept + live duplicate, never the erased duplicate.
    expect(await matchesOf('merged')).toEqual([{ partyId: kept, deals: [keptDeal, duplicateDeal] }]);
    expect(await matchesOf('kept')).toEqual([{ partyId: kept, deals: [keptDeal, duplicateDeal] }]);
    expect(await matchesOf('erased-dup')).toEqual([]);

    // Direct batched query checks: empty input, open-only, excludes erased duplicate, enforces perPartyLimit newest-first.
    const limitParty = await createParty({ kind: 'person', name: 'Gioi Han', email: 'limit@anphat.test' });
    const olderOpenDeal = (await createDeal(limitParty, 'Deal cu')).id;
    const newerOpenDeal = (await createDeal(limitParty, 'Deal moi')).id;
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.deal SET created_at = pg_catalog.now() - interval '1 hour' WHERE org_id = $1 AND id = $2`,
        [orgId, olderOpenDeal],
      );
    });
    expect(await api.query('crm.party.open_deals', { partyIds: [] }, { actor: asOwner(), orgId })).toEqual([]);
    const batched = await api.query<Array<{ id: string; partyId: string; stageKind: string; stageName: string }>>(
      'crm.party.open_deals',
      { partyIds: [company, companyDuplicate, kept, duplicate, erasedDuplicate, limitParty], perPartyLimit: 1 },
      { actor: asOwner(), orgId },
    );
    expect(batched.map((d) => d.id).sort()).toEqual(
      [companyDeal, companyDuplicateDeal, keptDeal, duplicateDeal, newerOpenDeal].sort(),
    );
    expect(batched.map((d) => d.id)).not.toContain(olderOpenDeal);
    expect(batched.map((d) => d.id)).not.toContain(companyWonDeal.id);
    expect(batched.map((d) => d.id)).not.toContain(erasedDuplicateDeal);
    expect(batched.every((d) => d.stageKind === 'open' && d.stageName.length > 0)).toBe(true);
    const batchedTwo = await api.query<Array<{ id: string }>>(
      'crm.party.open_deals',
      { partyIds: [limitParty], perPartyLimit: 2 },
      { actor: asOwner(), orgId },
    );
    expect(batchedTwo.map((d) => d.id)).toEqual([newerOpenDeal, olderOpenDeal]);

    const linked = await api.execute<MailCrossAppLinkCrmResult>(
      'mail.cross_app.link_crm',
      { threadId: await threadIdOf('company'), targetKind: 'crm_deal', targetId: companyDeal, logActivity: true },
      { actor: asOwner(), orgId },
    );
    expect(linked).toMatchObject({ dealId: companyDeal, partyId: company, alreadyLinked: false });
  });

  it('keeps Reply-To, answers it in the reply Vy drafts, and erases it with the person (#13785)', async () => {
    const message = {
      providerMessageId: 'flow-reply-to-1',
      providerThreadId: 'flow-thread-reply-to-1',
      providerFolderIds: ['INBOX'],
      direction: 'inbound' as const,
      fromAddress: 'noreply@forms.test',
      fromName: 'Website',
      toAddresses: [{ email: 'support@flow.test', name: null }],
      subject: 'Lien he moi',
      bodyText: 'Co khach de lai loi nhan.',
      sentAt: '2026-12-29T03:00:00.000Z',
    };
    const sync = (replyToAddresses: Array<{ email: string; name: string | null }>) =>
      workerRuntime.execute(
        'mail.sync.apply',
        {
          mailboxId: sharedBox.id,
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
          messages: [{ ...message, replyToAddresses }],
        },
        { actor: SYSTEM_SYNC, orgId },
      );
    const threadId = async () =>
      withAdmin(async (c) => {
        const { rows } = await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'flow-reply-to-1'`,
          [orgId],
        );
        return rows[0]!.thread_id;
      });
    const replyTo = async () => {
      const detail = await api.query<MailThreadDetailView>(
        'mail.thread.get',
        { threadId: await threadId() },
        { actor: asOwner(), orgId },
      );
      return detail.messages.find((m) => m.status === 'received')?.replyToAddresses;
    };

    // An address no send accepts is not kept, so the answer never gets stuck on it.
    await sync([
      { email: 'wordpress@localhost', name: null },
      { email: 'lan.replyto@customer.test', name: 'Lan' },
    ]);
    expect(await replyTo()).toEqual([{ email: 'lan.replyto@customer.test', name: 'Lan' }]);

    const draft = await draftMailReplyInteractive(
      { runtime: api, aiPort: null, aiEnabled: false, meter: memberMeter(api, asOwner(), {}), budget: new DraftBudget() },
      orgId,
      asOwner(),
      { threadId: await threadId(), language: 'vi', tone: 'concise', replyAll: false },
    );
    expect(draft.draft.message.toAddresses.map((a) => a.email)).toEqual(['lan.replyto@customer.test']);

    await api.execute(
      'kernel.personal_data.erase',
      { value: 'lan.replyto@customer.test' },
      {
        actor: { ...asOwner(), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) },
        orgId,
        idempotencyKey: randomUUID(),
      },
    );
    expect(JSON.stringify(await replyTo())).not.toContain('lan.replyto@customer.test');
    // Reading the email again never brings an erased address back.
    await sync([{ email: 'lan.replyto@customer.test', name: 'Lan' }]);
    expect(JSON.stringify(await replyTo())).not.toContain('lan.replyto@customer.test');
  });

  it('does not trigger 409 MAIL_THREAD_CHANGED when marking a thread read or flagged mid-LLM call (#13578)', async () => {
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: sharedBox.id,
        folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
        messages: [
          {
            providerMessageId: 'flow-readflag-1',
            providerThreadId: 'flow-thread-readflag-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'buyer@partner.test',
            fromName: 'Buyer Partner',
            toAddresses: [{ email: 'support@flow.test', name: 'Support' }],
            ccAddresses: [],
            bccAddresses: [],
            subject: 'Xac nhan lich giao hang',
            bodyText: 'Ben em xac nhan lich giao hang vao thu 5 tuan nay.',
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

    const threadId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'flow-thread-readflag-1'`,
        [orgId],
      );
      return r.rows[0]!.id;
    });

    const summarySource = await api.query<{ sourceDigest?: string }>(
      'mail.ai.summary_source',
      { threadId },
      { actor: asOwner(), orgId },
    );
    const draftSource = await api.query<{ sourceMessageId: string | null; sourceDigest?: string }>(
      'mail.ai.draft_reply_source',
      { threadId },
      { actor: asOwner(), orgId },
    );
    expect(summarySource.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(draftSource.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(draftSource.sourceMessageId).not.toBeNull();

    // Mark the thread read and flagged mid-flight (updates message.updated_at and thread.updated_at).
    await api.execute('mail.thread.mark_read', { threadId, read: true }, { actor: asOwner(), orgId });
    await api.execute('mail.thread.set_flagged', { threadId, flagged: true }, { actor: asOwner(), orgId });

    // Both persists using the pre-toggle sourceDigest must succeed without 409 MAIL_THREAD_CHANGED.
    const savedSummary = await api.execute<{ result: { persisted: boolean; summary: string } }>(
      'mail.ai.summarize_thread',
      {
        threadId,
        summary: 'Khach hang xac nhan lich giao hang thu 5.',
        source: 'ai',
        aiState: 'used',
        sourceDigest: summarySource.sourceDigest,
      },
      { actor: asOwner(), orgId },
    );
    expect(savedSummary.result.persisted).toBe(true);

    const savedDraft = await api.execute<{ result: { draft: { message: { status: string } } } }>(
      'mail.ai.draft_reply',
      {
        threadId,
        subject: 'Re: Xac nhan lich giao hang',
        bodyText: 'Cam on anh chi, ben em da ghi nhan lich giao hang thu 5.',
        replyAll: false,
        sourceMessageId: draftSource.sourceMessageId,
        sourceDigest: draftSource.sourceDigest,
        source: 'ai',
        aiState: 'used',
      },
      { actor: asOwner(), orgId },
    );
    expect(savedDraft.result.draft.message.status).toBe('draft');
  });

  it('filters the thread list on the server by unread, flagged, important and attachments across pages (#13617)', async () => {
    const threads = [
      { key: 'plain-new', minute: 4, isRead: true },
      { key: 'unread-new', minute: 3, isRead: false },
      { key: 'plain-old', minute: 2, isRead: true },
      { key: 'unread-old', minute: 1, isRead: false },
    ];
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: optOutBox.id,
        folders: [{ providerFolderId: 'FILTERS', name: 'Filters', kind: 'custom', sortOrder: 90 }],
        messages: threads.map((item) => ({
          providerMessageId: `flow-filter-${item.key}`,
          providerThreadId: `flow-filter-${item.key}`,
          providerFolderIds: ['FILTERS'],
          direction: 'inbound',
          fromAddress: 'filters@partner.test',
          fromName: 'Filter Partner',
          toAddresses: [{ email: 'support@flow.test', name: 'Support' }],
          ccAddresses: [],
          bccAddresses: [],
          subject: item.key,
          bodyText: 'Noi dung thu loc.',
          isRead: item.isRead,
          isFlagged: false,
          labels: [],
          sentAt: new Date(Date.UTC(2026, 11, 1, 8, item.minute)).toISOString(),
          attachments: [],
        })),
      },
      { actor: SYSTEM_SYNC, orgId },
    );
    const folderId = await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.thread
            SET is_flagged = provider_thread_id = 'flow-filter-plain-old',
                is_important = provider_thread_id = 'flow-filter-unread-old',
                has_attachments = provider_thread_id = 'flow-filter-plain-new'
          WHERE org_id = $1 AND provider_thread_id LIKE 'flow-filter-%'`,
        [orgId],
      );
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 AND provider_folder_id = 'FILTERS'`,
        [orgId, optOutBox.id],
      );
      return r.rows[0]!.id;
    });

    const list = async (input: Record<string, unknown>) => {
      const res = await api.query<{ items: Array<{ subject: string }>; nextCursor: unknown }>(
        'mail.thread.list',
        { mailboxId: optOutBox.id, folderId, ...input },
        { actor: asOwner(), orgId },
      );
      return { subjects: res.items.map((item) => item.subject), nextCursor: res.nextCursor };
    };

    expect((await list({})).subjects).toEqual(['plain-new', 'unread-new', 'plain-old', 'unread-old']);
    expect((await list({ flaggedOnly: true })).subjects).toEqual(['plain-old']);
    expect((await list({ importantOnly: true })).subjects).toEqual(['unread-old']);
    expect((await list({ attachmentsOnly: true })).subjects).toEqual(['plain-new']);
    expect((await list({ importantOnly: true, attachmentsOnly: true })).subjects).toEqual([]);

    // A page of one still reaches the older unread thread behind the read one.
    const first = await list({ unreadOnly: true, limit: 1 });
    expect(first.subjects).toEqual(['unread-new']);
    const second = await list({ unreadOnly: true, limit: 1, cursor: first.nextCursor });
    expect(second.subjects).toEqual(['unread-old']);
    expect(second.nextCursor).toBeNull();
  });

  it('resolves persisted channelId and parentMessageId on mail.thread.links across reloads and Messenger-off toggles (#13648)', async () => {
    const asOwnerMfa = () => ({
      type: 'user' as const,
      userId: ownerUserId,
      sessionId: ownerSessionId,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    });

    const createMember = async (tag: string, name: string) => {
      const email = `${tag}-${randomUUID().slice(0, 8)}@mail4b.test`;
      const userId = await upsertIdentity(appDb, {
        issuer: JWT_ISSUER,
        subject: `sub-${tag}-${randomUUID()}`,
        email,
        name,
      });
      const sessionId = randomUUID();
      const actor = () => ({ type: 'user' as const, userId, sessionId, aal: 'aal1' as const });
      const { acceptPath } = await api.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email, role: 'member' },
        { actor: asOwnerMfa(), orgId },
      );
      await api.executeOrgless(
        'kernel.member.invite.accept',
        { token: acceptPath.split('#')[1] },
        { actor: actor() },
      );
      return { userId, actor };
    };

    const memberC = await createMember('chatlink-c', 'Member C');

    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: sharedBox.id,
        folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
        messages: [
          {
            providerMessageId: 'flow-chatlink-13648',
            providerThreadId: 'flow-thread-chatlink-13648',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'vip@partner.test',
            fromName: 'VIP Partner',
            toAddresses: [{ email: 'support@flow.test', name: 'Support' }],
            ccAddresses: [],
            bccAddresses: [],
            subject: 'Trao doi hop dong moi',
            bodyText: 'Ben em gui noi dung trao doi hop dong.',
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

    const threadId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'flow-thread-chatlink-13648'`,
        [orgId],
      );
      return r.rows[0]!.id;
    });

    // Non-default public channel, private channel, and 1:1 DM.
    const supportPublic = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'public', name: 'Support Escalations' },
      { actor: asOwner(), orgId },
    );
    const execPrivate = await api.execute<{ id: string }>(
      'messenger.channel.create',
      { kind: 'private', name: 'Exec Private Review' },
      { actor: asOwner(), orgId },
    );
    const ownerMemberCDm = await api.execute<{ id: string }>(
      'messenger.dm.open',
      { peerUserId: memberC.userId },
      { actor: asOwner(), orgId },
    );
    const publicRoot = await api.execute<{ message: { id: string; channelId: string } }>(
      'messenger.message.send',
      { channelId: supportPublic.id, body: 'Thread root for customer escalation' },
      { actor: asOwner(), orgId },
    );

    const fwdPublic = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId, channelId: supportPublic.id, note: 'Public escalation' },
      { actor: asOwner(), orgId },
    );
    const fwdReply = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      {
        threadId,
        channelId: supportPublic.id,
        parentMessageId: publicRoot.message.id,
        note: 'Reply in escalation thread',
      },
      { actor: asOwner(), orgId },
    );
    const fwdPrivate = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId, channelId: execPrivate.id, note: 'Private exec review' },
      { actor: asOwner(), orgId },
    );
    const fwdDm = await api.execute<MailCrossAppForwardToChatResult>(
      'mail.cross_app.forward_to_chat',
      { threadId, channelId: ownerMemberCDm.id, note: 'Direct check with memberC' },
      { actor: asOwner(), orgId },
    );
    const linkedTask = await api.execute<MailCrossAppCreateTaskResult>(
      'mail.cross_app.create_task',
      { threadId, title: 'Follow up VIP contract' },
      { actor: asOwner(), orgId },
    );

    expect(fwdPublic.link.channelId).toBe(supportPublic.id);
    expect(fwdPublic.link.parentMessageId).toBeNull();
    const chatRow = await withAdmin(async (c) =>
      (
        await c.query<{ body: string }>(
          `SELECT body FROM ludy_messenger.message WHERE org_id = $1 AND id = $2`,
          [orgId, fwdPublic.messageId],
        )
      ).rows[0],
    );
    expect(chatRow?.body).toContain(`Mở chuỗi email: /mail?mailbox=${fwdPublic.link.mailboxId}&thread=${threadId}`);
    expect(fwdReply.link.channelId).toBe(supportPublic.id);
    expect(fwdReply.link.parentMessageId).toBe(publicRoot.message.id);
    expect(fwdPrivate.link.channelId).toBe(execPrivate.id);
    expect(fwdDm.link.channelId).toBe(ownerMemberCDm.id);

    const byTarget = (links: MailThreadLinkView[]) => new Map(links.map((l) => [l.targetId, l]));

    // 1. Fresh mail.thread.links query (simulating page reload) resolves all accessible channels and replies.
    const ownerLinks = byTarget(
      await api.query<MailThreadLinkView[]>('mail.thread.links', { threadId }, { actor: asOwner(), orgId }),
    );
    expect(ownerLinks.get(fwdPublic.messageId)?.channelId).toBe(supportPublic.id);
    expect(ownerLinks.get(fwdPublic.messageId)?.parentMessageId).toBeNull();
    expect(ownerLinks.get(fwdReply.messageId)?.channelId).toBe(supportPublic.id);
    expect(ownerLinks.get(fwdReply.messageId)?.parentMessageId).toBe(publicRoot.message.id);
    expect(ownerLinks.get(fwdPrivate.messageId)?.channelId).toBe(execPrivate.id);
    expect(ownerLinks.get(fwdDm.messageId)?.channelId).toBe(ownerMemberCDm.id);
    expect(ownerLinks.get(linkedTask.taskId)?.channelId).toBeUndefined();

    // 2. Turning Messenger OFF keeps mail.thread.links working while returning null channelIds.
    try {
      await withAdmin(async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['messenger']::text[] WHERE org_id = $1`, [orgId]);
      });
      const offLinks = byTarget(
        await api.query<MailThreadLinkView[]>('mail.thread.links', { threadId }, { actor: asOwner(), orgId }),
      );
      expect(offLinks.get(fwdPublic.messageId)?.channelId).toBeNull();
      expect(offLinks.get(fwdPrivate.messageId)?.channelId).toBeNull();
      expect(offLinks.get(fwdDm.messageId)?.channelId).toBeNull();
    } finally {
      await withAdmin(async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]);
      });
    }

    const restoredLinks = byTarget(
      await api.query<MailThreadLinkView[]>('mail.thread.links', { threadId }, { actor: asOwner(), orgId }),
    );
    expect(restoredLinks.get(fwdPublic.messageId)?.channelId).toBe(supportPublic.id);
    expect(restoredLinks.get(fwdPrivate.messageId)?.channelId).toBe(execPrivate.id);
  });
});
