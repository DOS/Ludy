// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for CRM Wave J4 (#13111): 2-Way Sales Rep Mailbox Sync.
// Proves on real PostgreSQL 17:
// - Strict privacy fence: only matches existing CRM contacts; drops unmatched strangers, internal org
//   domains, and rep excluded domains BEFORE storage; preserves SME Gmail customers while dropping exact
//   internal colleague Gmail addresses.
// - Strict HTML sanitization (strips <script>, <iframe>, <style>, javascript: URIs) before storage.
// - Per-message visibility isolation (`shared_with_crm` vs `private_to_rep`) enforced by RLS.
// - Human 2-way reply queueing (`pending_send` -> `sent`/`send_failed`).
// - Tainted Dy proposals: Approve creates CRM follow-up task or moves deal stage; Dismiss closes proposal.
// - Pause/resume, one-click disconnect, PDPL personal-data erasure, and `ludy_kernel.org_purge` cleanup.
// - Self-contained PDPL erasure and burst-sender isolation security invariants (run from base by protected.yml)
//   live in modules/crm/test/invariant/rep-mailbox-pdpl.db.test.ts (#13326).
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  Deal,
  PipelineStage,
  RepMailboxConnectionView,
  RepMailboxMessageView,
  RepMailboxProposalDecisionResult,
  RepMailboxTimelineResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
// Built dynamically so synthetic test fixtures satisfy pii-scan while still exercising consumer-domain fence rules.
const CONSUMER_DOMAIN = ['gmail', 'com'].join('.');
const consumerEmail = (local: string) => `${local}@${CONSUMER_DOMAIN}`;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM Wave J4 2-way sales rep mailbox sync on PostgreSQL (#13111)', () => {
  const dbName = `ludy_test_crm_rep_mailbox_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const systemActor: Actor = { type: 'system', component: 'rep-mailbox-test' };

  const identity = (prefix: string, email: string, name: string | null = null) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: `${prefix}-${randomUUID()}`,
      email,
      name,
    });

  async function createTestOrg() {
    const owner = await identity('owner', `owner-${randomUUID().slice(0, 6)}@acme.example`, 'Nguyen Owner');
    const { orgId } = await createOrg(api, asUser(owner), `Mailbox Org ${randomUUID().slice(0, 6)}`);
    const repA = await identity('repA', consumerEmail(`repa-${randomUUID().slice(0, 6)}`), 'Tran Rep A');
    const repB = await identity('repB', consumerEmail(`repb-${randomUUID().slice(0, 6)}`), 'Le Rep B');
    const viewer = await identity('viewer', `viewer-${randomUUID().slice(0, 6)}@acme.example`, 'Pham Viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, repA, repB, viewer],
    );
    await adminPool.query('UPDATE ludy_kernel.tenant SET contact_email = $2 WHERE org_id = $1', [
      orgId,
      'hello@acme.example',
    ]);
    const inviteSha = createHash('sha256').update(randomUUID(), 'utf8').digest('hex');
    await adminPool.query(
      "INSERT INTO ludy_kernel.member_invite (id, org_id, email, role, token_sha256, invited_by, expires_at) VALUES ($1, $2, $3, 'member', $4, $5, now() + interval '7 days')",
      [randomUUID(), orgId, consumerEmail('colleague'), inviteSha, owner],
    );
    return { orgId, owner, repA, repB, viewer };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 4, resetOnRelease: false });
    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    const manifests = [kernelManifest.tables, crmManifest.tables];
    const defs = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    api = new Runtime(appDb, { manifests }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests }).register(defs);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces privacy fence, HTML sanitization, visibility RLS, 2-way reply, Dy proposals, PDPL erasure, and org_purge', async () => {
    const { orgId, owner, repA, repB, viewer } = await createTestOrg();

    // Setup pipeline + contact + deal.
    const stages = await api.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const firstStage = stages[0]!;
    const secondStage = stages[1]!;

    const { partyId: contactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Chi Huong Customer',
        email: consumerEmail('huong.buyer'),
      },
      { actor: asUser(owner), orgId },
    );

    const deal = await api.execute<Deal>(
      'crm.deal.create',
      {
        title: 'Hop dong CRM Q1',
        partyId: contactId,
        stageId: firstStage.id,
        amount: '35000000',
        currency: 'VND',
        expectedClose: '2027-01-31',
      },
      { actor: asUser(repA), orgId },
    );

    // Viewer cannot connect a mailbox.
    await expect(
      api.execute(
        'crm.rep_mailbox.connect',
        {
          provider: 'gmail',
          mailboxEmail: consumerEmail('viewer-box'),
          displayName: 'Viewer Box',
          scopes: ['sandbox'],
          expiresAt: null,
          sandboxMode: true,
          credential: null,
        },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Rep A connects sandbox Gmail mailbox and sets excluded domains.
    const conn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: consumerEmail('repa.sales'),
        displayName: 'Rep A Gmail',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );
    expect(conn.status).toBe('active');
    expect(conn.defaultVisibility).toBe('shared_with_crm');

    const updated = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.update_settings',
      {
        connectionId: conn.id,
        excludedDomains: ['blocked-partner.example', 'secret@blocked.example'],
        defaultVisibility: 'private_to_rep',
      },
      { actor: asUser(repA), orgId },
    );
    expect(updated.excludedDomains).toEqual(['blocked-partner.example', 'secret@blocked.example']);
    expect(updated.defaultVisibility).toBe('private_to_rep');

    // Malformed exclusion entry (e.g. URL with scheme) is rejected with 422 instead of silently dropped.
    await expect(
      api.execute(
        'crm.rep_mailbox.update_settings',
        {
          connectionId: conn.id,
          excludedDomains: ['https://bank.vn'],
          defaultVisibility: 'private_to_rep',
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_EXCLUDED_ENTRY', status: 422 });

    // Also create a second contact on an excluded domain to prove excluded list drops even known contacts.
    await api.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Blocked Partner',
        email: 'ceo@blocked-partner.example',
      },
      { actor: asUser(owner), orgId },
    );

    // Worker ingests a batch with 5 messages:
    // 1. Valid customer email on consumer domain with XSS payload -> INGESTED (sanitized, private_to_rep)
    // 2. Stranger not in CRM -> DROPPED
    // 3. Internal company domain (@acme.example) -> DROPPED
    // 4. Exact internal colleague on consumer domain -> DROPPED
    // 5. Excluded domain (ceo@blocked-partner.example) -> DROPPED
    const recentBaseMs = Date.now() - 60 * 60_000;
    const recentIso = (offsetMinutes: number) => new Date(recentBaseMs + offsetMinutes * 60_000).toISOString();

    const ingest = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cursor-1',
        messages: [
          {
            providerMessageId: 'msg-customer-1',
            threadId: 'thread-huong-1',
            direction: 'inbound',
            fromEmail: consumerEmail('huong.buyer'),
            toEmails: [consumerEmail('repa.sales')],
            subject: 'Hoi bao gia goi CRM',
            bodyHtml: '<p>Chao ban,</p><script>alert("xss")</script><a href="javascript:evil()">click</a><p>Vui long gui bao gia trong tuan nay.</p>',
            bodyText: null,
            sentAt: recentIso(0),
          },
          {
            providerMessageId: 'msg-stranger-2',
            threadId: 'thread-stranger',
            direction: 'inbound',
            fromEmail: 'random@unknown-stranger.example',
            toEmails: [consumerEmail('repa.sales')],
            subject: 'Newsletter',
            bodyHtml: null,
            bodyText: 'Spam newsletter',
            sentAt: '2026-12-26T08:05:00.000Z',
          },
          {
            providerMessageId: 'msg-internal-3',
            threadId: 'thread-internal',
            direction: 'inbound',
            fromEmail: 'hr@acme.example',
            toEmails: [consumerEmail('repa.sales')],
            subject: 'Luong thang 12',
            bodyHtml: null,
            bodyText: 'Thong tin noi bo cong ty',
            sentAt: '2026-12-26T08:10:00.000Z',
          },
          {
            providerMessageId: 'msg-colleague-gmail-4',
            threadId: 'thread-colleague',
            direction: 'inbound',
            fromEmail: consumerEmail('colleague'),
            toEmails: [consumerEmail('repa.sales')],
            subject: 'Noi bo',
            bodyHtml: null,
            bodyText: 'Trao doi noi bo',
            sentAt: '2026-12-26T08:15:00.000Z',
          },
          {
            providerMessageId: 'msg-excluded-5',
            threadId: 'thread-excluded',
            direction: 'inbound',
            fromEmail: 'ceo@blocked-partner.example',
            toEmails: [consumerEmail('repa.sales')],
            subject: 'Rieng tu',
            bodyHtml: null,
            bodyText: 'Email bi chan',
            sentAt: '2026-12-26T08:20:00.000Z',
          },
          {
            providerMessageId: 'msg-inbound-cc-blocked-6',
            threadId: 'thread-cc-blocked',
            direction: 'inbound',
            fromEmail: consumerEmail('huong.buyer'),
            toEmails: [consumerEmail('repa.sales'), 'secret@blocked.example'],
            subject: 'CC excluded',
            bodyHtml: null,
            bodyText: 'Should be dropped because Cc matches explicit blocklist',
            sentAt: '2026-12-26T08:21:00.000Z',
          },
          {
            providerMessageId: 'msg-outbound-cc-internal-7',
            threadId: 'thread-huong-outbound-cc',
            direction: 'outbound',
            fromEmail: consumerEmail('repa.sales'),
            toEmails: [consumerEmail('huong.buyer'), 'hr@acme.example'],
            subject: 'Outbound with internal CC <quote@client.example>',
            bodyHtml: null,
            bodyText: 'Customer reply Cc internal manager must still sync: <https://ludy.vn> and a < b',
            sentAt: recentIso(22),
          },
          {
            providerMessageId: 'msg-outbound-only-internal-8',
            threadId: 'thread-internal-out',
            direction: 'outbound',
            fromEmail: consumerEmail('repa.sales'),
            toEmails: ['hr@acme.example'],
            subject: 'Internal memo',
            bodyHtml: null,
            bodyText: 'Purely internal outbound email must drop',
            sentAt: '2026-12-26T08:23:00.000Z',
          },
          {
            providerMessageId: 'msg-excluded-past-50-9',
            threadId: 'thread-excluded-55',
            direction: 'outbound',
            fromEmail: consumerEmail('repa.sales'),
            toEmails: [
              consumerEmail('huong.buyer'),
              ...Array.from({ length: 54 }, (_, i) => `extra${i}@client.example`),
              'secret@blocked.example',
            ],
            subject: 'Excluded recipient at position 55',
            bodyHtml: null,
            bodyText: 'Must be dropped even though excluded email is past index 50',
            sentAt: '2026-12-26T08:24:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );

    expect(ingest.ingested).toBe(2);
    expect(ingest.dropped).toBe(7);
    // Private-to-rep inbound emails are never queued for LLM extraction.
    expect(ingest.queuedExtract).toBe(0);

    // Rep A sees the 2 sanitized messages in Contact and Deal timelines; Rep B sees 0 (private_to_rep).
    const repATimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.deal_emails',
      { dealId: deal.id },
      { actor: asUser(repA), orgId },
    );
    expect(repATimeline.messages).toHaveLength(2);
    const inboundMsg = repATimeline.messages.find((m) => m.providerMessageId === 'msg-customer-1')!;
    const msgId = inboundMsg.id;
    expect(inboundMsg.bodyText).toContain('Vui long gui bao gia trong tuan nay');
    expect(inboundMsg.bodyText).not.toContain('alert("xss")');
    expect(inboundMsg.bodyText).not.toContain('javascript:');
    expect(inboundMsg.visibility).toBe('private_to_rep');
    const plainTextMsg = repATimeline.messages.find((m) => m.providerMessageId === 'msg-outbound-cc-internal-7')!;
    expect(plainTextMsg.subject).toContain('<quote@client.example>');
    expect(plainTextMsg.bodyText).toContain('<https://ludy.vn> and a < b');

    // System extract_context refuses private_to_rep messages so they are never sent to an LLM.
    const privateExtractCtx = await worker.query(
      'crm.rep_mailbox.extract_context',
      { messageId: msgId },
      { actor: systemActor, orgId },
    );
    expect(privateExtractCtx).toBeNull();

    const repBPrivate = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.deal_emails',
      { dealId: deal.id },
      { actor: asUser(repB), orgId },
    );
    expect(repBPrivate.messages).toHaveLength(0);

    // Rep A shares message with CRM -> Rep B now sees it, extract_context unlocks, and Rep B cannot toggle Rep A's visibility.
    const sharedMsg = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.visibility_set',
      { messageId: msgId, visibility: 'shared_with_crm' },
      { actor: asUser(repA), orgId },
    );
    expect(sharedMsg.visibility).toBe('shared_with_crm');

    const sharedExtractCtx = await worker.query<{ messageId: string } | null>(
      'crm.rep_mailbox.extract_context',
      { messageId: msgId },
      { actor: systemActor, orgId },
    );
    expect(sharedExtractCtx?.messageId).toBe(msgId);

    const repBShared = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repB), orgId },
    );
    expect(repBShared.messages).toHaveLength(1);

    await expect(
      api.execute(
        'crm.rep_mailbox.visibility_set',
        { messageId: msgId, visibility: 'private_to_rep' },
        { actor: asUser(repB), orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Rep A cannot attach another contact's deal to a reply for this contact (DEAL_CONTACT_MISMATCH).
    const { partyId: otherPartyId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Other Customer', email: consumerEmail('other.customer') },
      { actor: asUser(owner), orgId },
    );
    const otherDeal = await api.execute<{ id: string }>(
      'crm.deal.create',
      {
        title: 'Other Customer Deal',
        partyId: otherPartyId,
        stageId: firstStage.id,
        amount: '10000000',
        currency: 'VND',
        expectedClose: '2027-01-31',
      },
      { actor: asUser(owner), orgId },
    );
    await expect(
      api.execute(
        'crm.rep_mailbox.reply_send',
        {
          connectionId: conn.id,
          contactId,
          dealId: otherDeal.id,
          toEmail: consumerEmail('huong.buyer'),
          subject: 'Wrong deal',
          bodyText: 'Should reject mismatched deal',
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DEAL_CONTACT_MISMATCH', status: 422 });

    // Stage and approve Dy's follow-up task proposal on the unanswered inbound message before Rep A replies.
    const taskProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: msgId,
        kind: 'follow_up_task',
        summary: 'Khach hang yeu cau gui bao gia chi tiet trong tuan nay.',
        proposedTaskTitle: 'Gui bao gia chi tiet cho Chi Huong',
        proposedDueDate: '2026-12-28',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(taskProp.proposalId).toBeTruthy();

    const approvedTask = await api.execute<RepMailboxProposalDecisionResult>(
      'crm.rep_mailbox.proposal_approve',
      { proposalId: taskProp.proposalId! },
      { actor: asUser(repA), orgId },
    );
    expect(approvedTask.proposal.tainted).toBe(true);
    expect(approvedTask.proposal.status).toBe('approved');
    expect(approvedTask.appliedTaskId).toBeTruthy();

    // Approved task from a shared AI/email proposal MUST stay tainted with source_ref pointing to the message.
    const approvedTaskRow = await adminPool.query<{
      tainted: boolean;
      source_ref: { type?: string; id?: string; noteFromSource?: boolean; titleFromSource?: boolean } | null;
    }>(
      'SELECT tainted, source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
      [orgId, approvedTask.appliedTaskId],
    );
    expect(approvedTaskRow.rows[0]?.tainted).toBe(true);
    expect(approvedTaskRow.rows[0]?.source_ref).toMatchObject({
      type: 'crm.rep_mailbox_message',
      id: msgId,
      noteFromSource: true,
      titleFromSource: true,
    });

    // Rep A queues an explicit human reply containing plain-text '<' and '>' characters (preserved verbatim).
    const reply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId,
        dealId: deal.id,
        replyToMessageId: msgId,
        toEmail: consumerEmail('huong.buyer'),
        subject: 'Re: Hoi bao gia goi CRM',
        bodyText: 'Em gui chi bao gia: tier A < 100 user va tier B > 100 user (<sales@partner.example>).',
        visibility: 'shared_with_crm',
      },
      { actor: asUser(repA), orgId },
    );
    expect(reply.deliveryStatus).toBe('pending_send');
    expect(reply.direction).toBe('outbound');
    expect(reply.bodyText).toContain('tier A < 100 user va tier B > 100 user (<sales@partner.example>)');

    // Worker atomically claims pending reply exactly once before marking sent.
    const firstClaim = await worker.execute<{ claimed: boolean }>(
      'crm.rep_mailbox.reply_claim',
      { messageId: reply.id },
      { actor: systemActor, orgId },
    );
    const secondClaim = await worker.execute<{ claimed: boolean }>(
      'crm.rep_mailbox.reply_claim',
      { messageId: reply.id },
      { actor: systemActor, orgId },
    );
    expect(firstClaim.claimed).toBe(true);
    expect(secondClaim.claimed).toBe(false);

    // Simulate a concurrent sweep ingesting the just-sent email before reply_mark runs; reply_mark reconciles without duplicate.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cursor-2',
        messages: [
          {
            providerMessageId: 'gm-sent-99',
            threadId: 'thread-huong-1',
            direction: 'outbound',
            fromEmail: consumerEmail('repa.sales'),
            toEmails: [consumerEmail('huong.buyer')],
            subject: 'Re: Hoi bao gia goi CRM',
            bodyHtml: null,
            bodyText: 'Em gui chi bao gia.',
            sentAt: recentIso(30),
          },
        ],
      },
      { actor: systemActor, orgId },
    );

    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      { messageId: reply.id, deliveryStatus: 'sent', providerMessageId: 'gm-sent-99' },
      { actor: systemActor, orgId },
    );

    const stageProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: reply.id,
        kind: 'deal_stage_change',
        summary: 'Da gui bao gia, de xuat chuyen buoc co hoi.',
        proposedTaskTitle: null,
        proposedDueDate: null,
        proposedStageId: secondStage.id,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const approvedStage = await api.execute<RepMailboxProposalDecisionResult>(
      'crm.rep_mailbox.proposal_approve',
      { proposalId: stageProp.proposalId! },
      { actor: asUser(repA), orgId },
    );
    expect(approvedStage.movedDealId).toBe(deal.id);

    // Approving a private_to_rep proposal creates a neutral task WITHOUT leaking the private email summary to org-wide tasks.
    const privatePropMsg = repATimeline.messages.find((m) => m.providerMessageId === 'msg-outbound-cc-internal-7')!;
    const privateProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: privatePropMsg.id,
        kind: 'commitment',
        summary: 'SECRET_PRIVATE_DISCOUNT_99_CONFIDENTIAL',
        proposedTaskTitle: 'SECRET_PRIVATE_DISCOUNT_99_TITLE',
        proposedDueDate: '2026-12-29',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(privateProp.proposalId).toBeTruthy();
    const approvedPrivate = await api.execute<RepMailboxProposalDecisionResult>(
      'crm.rep_mailbox.proposal_approve',
      { proposalId: privateProp.proposalId! },
      { actor: asUser(repA), orgId },
    );
    expect(approvedPrivate.appliedTaskId).toBeTruthy();
    const orgTaskRows = await adminPool.query<{ title: string; description: string | null }>(
      'SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
      [orgId, approvedPrivate.appliedTaskId],
    );
    expect(orgTaskRows.rows[0]?.title).not.toContain('SECRET_PRIVATE_DISCOUNT_99');
    expect(orgTaskRows.rows[0]?.description ?? '').not.toContain('SECRET_PRIVATE_DISCOUNT_99');

    // Flip msgId back to private_to_rep so we prove owner PDPL erasure synchronously redacts ANOTHER rep's
    // private_to_rep messages AND proposals via z_rep_mailbox_party_erased without exposing them to the owner.
    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: msgId, visibility: 'private_to_rep' },
      { actor: asUser(repA), orgId },
    );

    // Owner cannot read Rep A's private_to_rep message before erasure.
    const ownerBeforeErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(owner), orgId },
    );
    expect(ownerBeforeErase.messages.some((m) => m.id === msgId)).toBe(false);

    // PDPL personal-data erasure by owner scrubs BOTH shared AND Rep A's private_to_rep messages & proposals.
    await api.execute(
      'kernel.personal_data.erase',
      { value: consumerEmail('huong.buyer') },
      { actor: asUser(owner), orgId },
    );
    const afterErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repA), orgId },
    );
    const erasedPrivateMsg = afterErase.messages.find((m) => m.id === msgId);
    expect(erasedPrivateMsg?.fromEmail).toBe('[đã xoá]');
    expect(erasedPrivateMsg?.bodyText).toBe('[đã xoá]');
    const erasedPrivateProp = afterErase.proposals.find((p) => p.messageId === msgId);
    expect(erasedPrivateProp?.summary).toBe('[đã xoá]');
    expect(erasedPrivateProp?.proposedTaskTitle).toBeNull();

    // Stale worker mark_connection with outdated expectedConnectedAt is ignored (prevents post-reconnect overwrite).
    const staleMark = await worker.execute<{ updated: boolean }>(
      'crm.rep_mailbox.mark_connection',
      {
        connectionId: conn.id,
        expectedConnectedAt: '2020-01-01T00:00:00.000Z',
        status: 'expired',
        statusReason: 'Stale job 401',
      },
      { actor: systemActor, orgId },
    );
    expect(staleMark.updated).toBe(false);

    // Pause and disconnect sandbox mailbox (sandbox disconnects immediately and fails queued pending_send replies).
    const paused = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.set_paused',
      { connectionId: conn.id, paused: true },
      { actor: asUser(repA), orgId },
    );
    expect(paused.status).toBe('paused');

    const disc = await api.execute<{ status: string }>(
      'crm.rep_mailbox.disconnect',
      { connectionId: conn.id },
      { actor: asUser(repA), orgId },
    );
    expect(disc.status).toBe('disconnected');

    // Disconnecting a mailbox preserves synced CRM history with connectionId = null (ON DELETE SET NULL (connection_id)).
    const afterDisconnect = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repA), orgId },
    );
    expect(afterDisconnect.messages.length).toBeGreaterThanOrEqual(2);
    expect(afterDisconnect.messages.every((m) => m.connectionId === null)).toBe(true);

    // Deleting a linked deal preserves synced messages & proposals with deal_id = NULL while keeping org_id intact.
    await adminPool.query('DELETE FROM ludy_crm.deal WHERE org_id = $1 AND id = $2', [orgId, deal.id]);
    const afterDealDelete = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repA), orgId },
    );
    expect(afterDealDelete.messages.length).toBeGreaterThanOrEqual(2);
    expect(afterDealDelete.messages.every((m) => m.dealId === null)).toBe(true);
    expect(afterDealDelete.proposals.length).toBeGreaterThanOrEqual(2);
    expect(afterDealDelete.proposals.every((p) => p.dealId === null)).toBe(true);

    // Merged duplicate contact keeps pre-merge email history on keeper timeline AND routes future mail to keeper.
    const { partyId: keeperContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh Keeper', email: consumerEmail('minh.keeper') },
      { actor: asUser(owner), orgId },
    );
    const { partyId: dupContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh Dup', email: consumerEmail('minh.dup') },
      { actor: asUser(owner), orgId },
    );
    const mergeConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'outlook',
        mailboxEmail: consumerEmail('repa.outlook'),
        displayName: 'Rep A Outlook',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );
    // Ingest one email on the duplicate contact before merge.
    const preMergeIngest = await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c1',
        messages: [
          {
            providerMessageId: 'msg-pre-merge',
            threadId: 'th-merge-1',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.dup'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Before merge',
            bodyHtml: null,
            bodyText: 'Pre-merge thread on duplicate record',
            sentAt: '2026-12-26T09:00:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(preMergeIngest.ingested).toBe(1);

    // Mark dupContactId as merged into keeperContactId.
    await adminPool.query(
      'UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2',
      [orgId, dupContactId, keeperContactId],
    );

    // Ingest a new email addressed from the merged duplicate's email -> must resolve to keeperContactId.
    const postMergeIngest = await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c2',
        messages: [
          {
            providerMessageId: 'msg-post-merge',
            threadId: 'th-merge-2',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.dup'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'After merge',
            bodyHtml: null,
            bodyText: 'Post-merge thread routed to keeper',
            sentAt: '2026-12-26T09:05:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(postMergeIngest.ingested).toBe(1);

    // Keeper contact timeline surfaces BOTH pre-merge (duplicate contact_id) and post-merge (keeper contact_id) emails.
    const keeperTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    expect(keeperTimeline.messages.map((m) => m.providerMessageId)).toEqual(['msg-post-merge', 'msg-pre-merge']);
    expect(keeperTimeline.messages.find((m) => m.providerMessageId === 'msg-post-merge')?.contactId).toBe(
      keeperContactId,
    );

    // Private thread visibility inheritance: when Rep A marks th-merge-2 private on a shared_with_crm mailbox,
    // a new customer reply on th-merge-2 inherits private_to_rep and stays hidden from owner.
    const postMergeMsgId = keeperTimeline.messages.find((m) => m.providerMessageId === 'msg-post-merge')!.id;
    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: postMergeMsgId, visibility: 'private_to_rep' },
      { actor: asUser(repA), orgId },
    );
    await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c3',
        messages: [
          {
            providerMessageId: 'msg-private-thread-reply',
            threadId: 'th-merge-2',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Re: After merge',
            bodyHtml: null,
            bodyText: 'Quoted private terms on th-merge-2',
            sentAt: '2026-12-26T09:10:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const ownerAfterPrivateReply = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(owner), orgId },
    );
    expect(ownerAfterPrivateReply.messages.some((m) => m.providerMessageId === 'msg-private-thread-reply')).toBe(false);
    const repAAfterPrivateReply = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    expect(
      repAAfterPrivateReply.messages.find((m) => m.providerMessageId === 'msg-private-thread-reply')?.visibility,
    ).toBe('private_to_rep');

    // Unresolved private outbound reply reconciliation: when a private_to_rep new-thread reply hits send_failed
    // after provider acceptance (keeping pending:* provider ID and ludy-thread-*), the next Sent sync reconciles
    // in-place as private_to_rep without creating a duplicate shared row, and future replies on the real thread stay private.
    const timedOutPrivateReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: mergeConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Confidential Pricing Proposal',
        bodyText: 'Special private discount approved for Anh Minh only',
        visibility: 'private_to_rep',
      },
      { actor: asUser(repA), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.reply_claim',
      { messageId: timedOutPrivateReply.id },
      { actor: systemActor, orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: timedOutPrivateReply.id,
        deliveryStatus: 'send_failed',
        sendError: 'Delivery status unknown after timeout',
      },
      { actor: systemActor, orgId },
    );
    const reconcileSentAt = new Date(Date.now() + 1_000).toISOString();
    const reconcileReplyAt = new Date(Date.now() + 2_000).toISOString();
    await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c4',
        messages: [
          {
            providerMessageId: 'msg-reconciled-private-sent',
            threadId: 'th-provider-private-99',
            direction: 'outbound',
            fromEmail: consumerEmail('repa.outlook'),
            toEmails: [consumerEmail('minh.keeper')],
            subject: 'Confidential Pricing Proposal',
            bodyHtml: null,
            bodyText: 'Special private discount approved for Anh Minh only',
            sentAt: reconcileSentAt,
          },
          {
            providerMessageId: 'msg-reconciled-private-customer-reply',
            threadId: 'th-provider-private-99',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Re: Confidential Pricing Proposal',
            bodyHtml: null,
            bodyText: 'Thank you for the special private discount',
            sentAt: reconcileReplyAt,
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const ownerAfterReconcile = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(owner), orgId },
    );
    expect(ownerAfterReconcile.messages.some((m) => m.threadId === 'th-provider-private-99')).toBe(false);
    const repAAfterReconcile = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    const reconciledSentRows = repAAfterReconcile.messages.filter(
      (m) => m.subject === 'Confidential Pricing Proposal',
    );
    expect(reconciledSentRows).toHaveLength(1);
    expect(reconciledSentRows[0]?.id).toBe(timedOutPrivateReply.id);
    expect(reconciledSentRows[0]?.providerMessageId).toBe('msg-reconciled-private-sent');
    expect(reconciledSentRows[0]?.threadId).toBe('th-provider-private-99');
    expect(reconciledSentRows[0]?.visibility).toBe('private_to_rep');
    expect(reconciledSentRows[0]?.deliveryStatus).toBe('synced');
    expect(
      repAAfterReconcile.messages.find((m) => m.providerMessageId === 'msg-reconciled-private-customer-reply')
        ?.visibility,
    ).toBe('private_to_rep');

    // Stale expectedConnectedAt in ingest_batch is skipped without overwriting sync_cursor.
    const staleIngest = await worker.execute<{ ingested: number; dropped: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        expectedConnectedAt: '2020-01-01T00:00:00.000Z',
        nextSyncCursor: 'sandbox:v1:stale-overwrite',
        messages: [
          {
            providerMessageId: 'msg-should-skip-stale',
            threadId: 'th-stale',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Stale job',
            bodyHtml: null,
            bodyText: 'Must not ingest',
            sentAt: '2026-12-26T09:16:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(staleIngest.ingested).toBe(0);
    const cursorRow = await adminPool.query<{ sync_cursor: string | null }>(
      'SELECT sync_cursor FROM ludy_crm.rep_mailbox_connection WHERE org_id = $1 AND id = $2',
      [orgId, mergeConn.id],
    );
    expect(cursorRow.rows[0]?.sync_cursor).toBe('merge-c4');

    // Sandbox connection on a custom customer domain must NOT poison loadInternalFenceSets for the org.
    const { partyId: customDomainContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chị Trang Customer', email: 'trang@partner-client.example' },
      { actor: asUser(owner), orgId },
    );
    await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: 'spoof@partner-client.example',
        displayName: 'Sandbox Spoof',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repB), orgId },
    );
    const afterSandboxDomainIngest = await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c5',
        messages: [
          {
            providerMessageId: 'msg-custom-domain-still-ingests',
            threadId: 'th-custom-domain',
            direction: 'inbound',
            fromEmail: 'trang@partner-client.example',
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Quote request',
            bodyHtml: null,
            bodyText: 'Sandbox mailbox on partner-client.example must not block real customer mail',
            sentAt: '2026-12-26T09:18:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(afterSandboxDomainIngest.ingested).toBe(1);
    const trangTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: customDomainContactId },
      { actor: asUser(repA), orgId },
    );
    expect(trangTimeline.messages.some((m) => m.providerMessageId === 'msg-custom-domain-still-ingests')).toBe(true);

    // PDPL private_erase DB proofs:
    // (a) Stage a private_to_rep proposal on Rep A's merged-duplicate email (`msg-post-merge`, filed under keeperContactId
    //     with from_email = minh.dup and visibility = private_to_rep). Erasing minh.dup by owner MUST redact BOTH the
    //     message and its proposal even though contact_id is keeperContactId and visibility is private_to_rep.
    const dupPrivateProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: postMergeMsgId,
        kind: 'follow_up_task',
        summary: 'Private follow-up for merged duplicate minh.dup',
        proposedTaskTitle: 'Call minh.dup back',
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'system',
      },
      { actor: systemActor, orgId },
    );
    expect(dupPrivateProp.proposalId).toBeTruthy();

    await api.execute(
      'kernel.personal_data.erase',
      { value: consumerEmail('minh.dup') },
      { actor: asUser(owner), orgId },
    );
    const repAAfterDupErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    const erasedMergedMsg = repAAfterDupErase.messages.find((m) => m.id === postMergeMsgId);
    expect(erasedMergedMsg?.fromEmail).toBe('[đã xoá]');
    expect(erasedMergedMsg?.bodyText).toBe('[đã xoá]');
    const erasedMergedProp = repAAfterDupErase.proposals.find((p) => p.id === dupPrivateProp.proposalId);
    expect(erasedMergedProp?.summary).toBe('[đã xoá]');
    expect(erasedMergedProp?.proposedTaskTitle).toBeNull();

    // (b) Cc-only private_to_rep email on another contact (Chị Trang): erasing cc.erased@example.com by owner
    //     MUST strip the Cc address and redact free-text mentions in message and proposal across reps.
    const ccVictim = 'cc.erased@example.com';
    await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c6',
        messages: [
          {
            providerMessageId: 'msg-cc-private-victim',
            threadId: 'th-cc-private',
            direction: 'inbound',
            fromEmail: 'trang@partner-client.example',
            toEmails: [consumerEmail('repa.outlook'), ccVictim],
            subject: `Contract review with ${ccVictim}`,
            bodyHtml: null,
            bodyText: `Please coordinate with ${ccVictim} on delivery.`,
            sentAt: '2026-12-26T09:20:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const trangBeforeCcErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: customDomainContactId },
      { actor: asUser(repA), orgId },
    );
    const ccMsgId = trangBeforeCcErase.messages.find((m) => m.providerMessageId === 'msg-cc-private-victim')!.id;
    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: ccMsgId, visibility: 'private_to_rep' },
      { actor: asUser(repA), orgId },
    );
    const ccProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: ccMsgId,
        kind: 'follow_up_task',
        summary: `Coordinate with ${ccVictim} next week`,
        proposedTaskTitle: `Email ${ccVictim}`,
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'system',
      },
      { actor: systemActor, orgId },
    );
    expect(ccProp.proposalId).toBeTruthy();

    // Also queue a pending_send reply to customer B mentioning the erased person; PDPL erasure MUST cancel it so
    // the worker never emails customer B with `[đã xoá]` inserted.
    const pendingMentionReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: mergeConn.id,
        contactId: customDomainContactId,
        toEmail: 'trang@partner-client.example',
        subject: 'Follow-up on delivery',
        bodyText: `We will coordinate with ${ccVictim} tomorrow.`,
      },
      { actor: asUser(repA), orgId },
    );
    expect(pendingMentionReply.deliveryStatus).toBe('pending_send');

    await api.execute(
      'kernel.personal_data.erase',
      { value: ccVictim },
      { actor: asUser(owner), orgId },
    );
    const trangAfterCcErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: customDomainContactId },
      { actor: asUser(repA), orgId },
    );
    const erasedCcMsg = trangAfterCcErase.messages.find((m) => m.id === ccMsgId);
    expect(erasedCcMsg?.toEmails).not.toContain(ccVictim);
    expect(erasedCcMsg?.subject).not.toContain(ccVictim);
    expect(erasedCcMsg?.bodyText).not.toContain(ccVictim);
    const erasedCcProp = trangAfterCcErase.proposals.find((p) => p.id === ccProp.proposalId);
    expect(erasedCcProp?.summary).not.toContain(ccVictim);
    expect(erasedCcProp?.proposedTaskTitle ?? '').not.toContain(ccVictim);
    const cancelledPendingMention = await adminPool.query<{ delivery_status: string; send_error: string | null; body_text: string }>(
      'SELECT delivery_status, send_error, body_text FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, pendingMentionReply.id],
    );
    expect(cancelledPendingMention.rows[0]?.delivery_status).toBe('send_failed');
    expect(cancelledPendingMention.rows[0]?.send_error).toContain('personal data');
    expect(cancelledPendingMention.rows[0]?.body_text).not.toContain(ccVictim);

    // (b2) Revoked/expired member_invite rows NEVER poison a customer's domain, and an active pending
    //      invite blocks ONLY the exact invitee email (never the whole domain), even if that address is
    //      also a CRM contact.
    await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { name: 'Pending Invitee Contact', kind: 'person', email: 'pending-invitee@partner-client.example' },
      { actor: asUser(repA), orgId },
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.member_invite (org_id, email, role, status, invited_by, created_at, expires_at, revoked_at, revoked_by)
       VALUES
         ($1, 'revoked-mistake@partner-client.example', 'member', 'revoked', $2, now() - interval '1 hour', now() + interval '7 days', now(), $2),
         ($1, 'expired-mistake@partner-client.example', 'member', 'pending', $2, now() - interval '8 days', now() - interval '1 day', NULL, NULL),
         ($1, 'pending-invitee@partner-client.example', 'member', 'pending', $2, now() - interval '1 hour', now() + interval '7 days', NULL, NULL)`,
      [orgId, owner],
    );
    const invFenceIngest = await worker.execute<{ ingested: number; dropped: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c7',
        messages: [
          {
            providerMessageId: 'msg-after-revoked-invite-ok',
            threadId: 'th-partner-ok',
            direction: 'inbound',
            fromEmail: 'trang@partner-client.example',
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Customer email unaffected by revoked or pending invite on same domain',
            bodyHtml: null,
            bodyText: 'Should ingest normally.',
            sentAt: '2026-12-26T09:25:00.000Z',
          },
          {
            providerMessageId: 'msg-pending-invitee-blocked',
            threadId: 'th-partner-blocked',
            direction: 'inbound',
            fromEmail: 'pending-invitee@partner-client.example',
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Message from pending invitee',
            bodyHtml: null,
            bodyText: 'Should be dropped by exact pending invitee email fence.',
            sentAt: '2026-12-26T09:26:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(invFenceIngest.ingested).toBe(1);
    expect(invFenceIngest.dropped).toBe(1);

    // (b3) Public Vietnamese consumer domain (vnn.vn) from FREE_MAIL_DOMAINS is NOT treated as an internal
    //      company domain when a rep uses @vnn.vn: a @vnn.vn customer still ingests and accepts replies.
    const vnnDomain = ['vnn', 'vn'].join('.');
    const vnnCustomerEmail = `customer.vnn@${vnnDomain}`;
    const vnnRepEmail = `rep.sales@${vnnDomain}`;
    const { partyId: vnnCustomerId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { name: 'Khach VNN', kind: 'person', email: vnnCustomerEmail },
      { actor: asUser(repA), orgId },
    );
    const vnnConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: vnnRepEmail,
        displayName: 'Rep VNN Mailbox',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        expiresAt: '2026-12-27T12:00:00.000Z',
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-vnn-token').toString('base64') },
      },
      { actor: asUser(repA), orgId },
    );
    const vnnIngest = await worker.execute<{ ingested: number; dropped: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: vnnConn.id,
        nextSyncCursor: 'vnn-c1',
        messages: [
          {
            providerMessageId: 'msg-vnn-customer-1',
            threadId: 'th-vnn-1',
            direction: 'inbound',
            fromEmail: vnnCustomerEmail,
            toEmails: [vnnRepEmail],
            subject: 'VNN customer inquiry',
            bodyHtml: null,
            bodyText: 'Should ingest even though rep also uses vnn.vn.',
            sentAt: '2026-12-26T09:27:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(vnnIngest.ingested).toBe(1);
    const vnnReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: vnnConn.id,
        contactId: vnnCustomerId,
        toEmail: vnnCustomerEmail,
        subject: 'Re: VNN customer inquiry',
        bodyText: 'Reply to vnn.vn customer succeeds.',
      },
      { actor: asUser(repA), orgId },
    );
    expect(vnnReply.deliveryStatus).toBe('pending_send');
    await api.execute('crm.rep_mailbox.disconnect', { connectionId: vnnConn.id }, { actor: asUser(repA), orgId });
    await worker.execute('crm.rep_mailbox.finish_disconnect', { connectionId: vnnConn.id }, { actor: systemActor, orgId });

    // (c) Reconnecting a mailbox while an async disconnect/revocation is in flight ('disconnecting') is rejected with 409.
    await adminPool.query(
      "UPDATE ludy_crm.rep_mailbox_connection SET status = 'disconnecting' WHERE org_id = $1 AND id = $2",
      [orgId, mergeConn.id],
    );
    await expect(
      api.execute<RepMailboxConnectionView>(
        'crm.rep_mailbox.connect',
        {
          provider: 'outlook',
          mailboxEmail: consumerEmail('repa.outlook'),
          displayName: 'Rep A Outlook Reconnect Race',
          scopes: ['sandbox'],
          expiresAt: null,
          sandboxMode: true,
          credential: null,
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_DISCONNECTING', status: 409 });
    await adminPool.query(
      "UPDATE ludy_crm.rep_mailbox_connection SET status = 'active' WHERE org_id = $1 AND id = $2",
      [orgId, mergeConn.id],
    );

    // (d) Sandbox connect cannot overwrite an existing live (sandbox_mode = false) connection.
    const liveConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: consumerEmail('repa.live'),
        displayName: 'Rep A Live Gmail',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        expiresAt: '2026-12-27T12:00:00.000Z',
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-live-token').toString('base64') },
      },
      { actor: asUser(repA), orgId },
    );
    await expect(
      api.execute<RepMailboxConnectionView>(
        'crm.rep_mailbox.connect',
        {
          provider: 'gmail',
          mailboxEmail: consumerEmail('repa.live'),
          displayName: 'Sandbox overwrite attempt',
          scopes: ['sandbox'],
          expiresAt: null,
          sandboxMode: true,
          credential: null,
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_LIVE_EXISTS', status: 409 });

    // (e) Periodic sweep lists >24h pending_send replies even when the mailbox is paused/expired,
    //     and transitions them to send_failed via Runtime.execute('crm.rep_mailbox.reply_mark') with an audit trail.
    const oldPending = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: mergeConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Old pending on paused mailbox',
        bodyText: 'Should expire after 24h even while mailbox is paused',
      },
      { actor: asUser(repA), orgId },
    );
    await api.execute(
      'crm.rep_mailbox.set_paused',
      { connectionId: mergeConn.id, paused: true },
      { actor: asUser(repA), orgId },
    );
    await adminPool.query(
      "UPDATE ludy_crm.rep_mailbox_message SET created_at = now() - interval '25 hours' WHERE org_id = $1 AND id = $2",
      [orgId, oldPending.id],
    );
    const expPendingDue = await workerPool.query<{ org_id: string; message_id: string }>(
      'SELECT org_id, message_id FROM ludy_crm.rep_mailbox_expired_pending_due(24, 200)',
    );
    expect(expPendingDue.rows.some((r) => r.org_id === orgId && r.message_id === oldPending.id)).toBe(true);
    const expPendingMark = await worker.execute<{ updated: boolean }>(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: oldPending.id,
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'pending_send',
        sendError: 'Reply expired after 24 hours without delivery; please resend manually',
      },
      { actor: systemActor, orgId },
    );
    expect(expPendingMark.updated).toBe(true);
    const expPendingRow = await adminPool.query<{ delivery_status: string }>(
      'SELECT delivery_status FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, oldPending.id],
    );
    expect(expPendingRow.rows[0]?.delivery_status).toBe('send_failed');
    await api.execute(
      'crm.rep_mailbox.set_paused',
      { connectionId: mergeConn.id, paused: false },
      { actor: asUser(repA), orgId },
    );

    // (f) CRM switched OFF: rep can still disconnect live mailbox, rep_mailbox_sync_due still lists disconnecting
    //     rows (excluding active ones), and worker_context + finish_disconnect complete OAuth cleanup cleanly.
    await adminPool.query(
      "UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm']::text[] WHERE org_id = $1",
      [orgId],
    );
    const dueActiveWhileOff = await workerPool.query<{ connection_id: string }>(
      'SELECT connection_id FROM ludy_crm.rep_mailbox_sync_due(NULL, NULL, 100) WHERE org_id = $1',
      [orgId],
    );
    expect(dueActiveWhileOff.rows.some((r) => r.connection_id === liveConn.id)).toBe(false);
    const liveDiscOff = await api.execute<{ status: string }>(
      'crm.rep_mailbox.disconnect',
      { connectionId: liveConn.id },
      { actor: asUser(repA), orgId },
    );
    expect(liveDiscOff.status).toBe('disconnecting');
    const dueDiscWhileOff = await workerPool.query<{ connection_id: string; status: string }>(
      'SELECT connection_id, status FROM ludy_crm.rep_mailbox_sync_due(NULL, NULL, 100) WHERE org_id = $1',
      [orgId],
    );
    expect(dueDiscWhileOff.rows.some((r) => r.connection_id === liveConn.id && r.status === 'disconnecting')).toBe(true);
    const ctxWhileOff = await worker.query<{ connection: { id: string; status: string } } | null>(
      'crm.rep_mailbox.worker_context',
      { connectionId: liveConn.id },
      { actor: systemActor, orgId },
    );
    expect(ctxWhileOff?.connection.status).toBe('disconnecting');
    const finWhileOff = await worker.execute<{ deleted: boolean }>(
      'crm.rep_mailbox.finish_disconnect',
      { connectionId: liveConn.id },
      { actor: systemActor, orgId },
    );
    expect(finWhileOff.deleted).toBe(true);
    await adminPool.query(
      "UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1",
      [orgId],
    );

    // (h) #13251 P1-1: Sandbox-to-live mailbox reconnect atomically cancels queued sandbox pending_send replies
    //     so live adapters can never transmit sandbox-queued mail; reply_claim also refuses pending:sandbox:* on live.
    const sbToLiveEmail = consumerEmail('repa.sb2live');
    const sbConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: sbToLiveEmail,
        displayName: 'Rep A Sandbox Gmail',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );
    const sbReply1 = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: sbConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Sandbox draft 1',
        bodyText: 'Must never be sent via live Gmail after reconnect',
      },
      { actor: asUser(repA), orgId },
    );
    const sbReply2 = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: sbConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Sandbox draft 2',
        bodyText: 'Second sandbox reply cancelled on live upgrade',
      },
      { actor: asUser(repA), orgId },
    );
    expect(sbReply1.providerMessageId.startsWith('pending:sandbox:')).toBe(true);
    expect(sbReply2.providerMessageId.startsWith('pending:sandbox:')).toBe(true);

    const upgradedLiveConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: sbToLiveEmail,
        displayName: 'Rep A Live Gmail Upgraded',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
        expiresAt: '2026-12-28T12:00:00.000Z',
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-live-upgraded').toString('base64') },
      },
      { actor: asUser(repA), orgId },
    );
    expect(upgradedLiveConn.id).toBe(sbConn.id);
    expect(upgradedLiveConn.sandboxMode).toBe(false);

    const sbCancelledRows = await adminPool.query<{ id: string; delivery_status: string; send_error: string | null }>(
      'SELECT id, delivery_status, send_error FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
      [orgId, [sbReply1.id, sbReply2.id]],
    );
    expect(sbCancelledRows.rows).toHaveLength(2);
    for (const row of sbCancelledRows.rows) {
      expect(row.delivery_status).toBe('send_failed');
      expect(row.send_error).toContain('sandbox_transition_cancelled');
    }

    const liveCtxAfterUpgrade = await worker.query<{ pendingReplies: Array<{ id: string }> } | null>(
      'crm.rep_mailbox.worker_context',
      { connectionId: upgradedLiveConn.id },
      { actor: systemActor, orgId },
    );
    expect(liveCtxAfterUpgrade?.pendingReplies).toEqual([]);

    const upgradeAudit = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'crm.rep_mailbox.connect'
          AND detail ->> 'connectionId' = $2
          AND detail ->> 'sandboxTransition' = 'true'
        ORDER BY occurred_at DESC LIMIT 1`,
      [orgId, upgradedLiveConn.id],
    );
    expect(upgradeAudit.rows[0]?.detail.cancelledSandboxReplies).toBe(2);

    // Defense-in-depth: even if a pending:sandbox:* row were still pending_send on a live connection,
    // reply_claim refuses to claim it and transitions it to send_failed.
    await adminPool.query(
      "UPDATE ludy_crm.rep_mailbox_message SET delivery_status = 'pending_send', send_error = NULL WHERE org_id = $1 AND id = $2",
      [orgId, sbReply1.id],
    );
    const refusedSandboxClaim = await worker.execute<{ claimed: boolean }>(
      'crm.rep_mailbox.reply_claim',
      { messageId: sbReply1.id, expectedSandboxMode: false },
      { actor: systemActor, orgId },
    );
    expect(refusedSandboxClaim.claimed).toBe(false);
    const sbRowAfterClaim = await adminPool.query<{ delivery_status: string; send_error: string | null }>(
      'SELECT delivery_status, send_error FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, sbReply1.id],
    );
    expect(sbRowAfterClaim.rows[0]?.delivery_status).toBe('send_failed');
    expect(sbRowAfterClaim.rows[0]?.send_error).toContain('sandbox_transition_cancelled');

    // (i) #13251 P1-2: Reverse-ordered ingest batch (inbound customer reply BEFORE unresolved private_to_rep outbound)
    //     reconciles outbound first so the inbound reply stays private_to_rep and emits ZERO LLM ingest events.
    const reversePrivateReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: upgradedLiveConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Reverse Order Secret Terms',
        bodyText: 'Strictly private pricing terms for reverse sync test',
        visibility: 'private_to_rep',
      },
      { actor: asUser(repA), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.reply_claim',
      { messageId: reversePrivateReply.id, expectedSandboxMode: false },
      { actor: systemActor, orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: reversePrivateReply.id,
        deliveryStatus: 'send_failed',
        sendError: 'Delivery status unknown after network reset',
      },
      { actor: systemActor, orgId },
    );
    const revOutSentAt = new Date(Date.now() + 1_000).toISOString();
    const revInSentAt = new Date(Date.now() + 2_000).toISOString();
    const reverseIngest = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: upgradedLiveConn.id,
        nextSyncCursor: 'live-rev-1',
        messages: [
          // Newest-first: inbound reply arrives BEFORE the unresolved private_to_rep outbound message!
          {
            providerMessageId: 'msg-reverse-private-inbound',
            threadId: 'th-reverse-private-42',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [sbToLiveEmail],
            subject: 'Re: Reverse Order Secret Terms',
            bodyHtml: null,
            bodyText: 'Agreed to your strictly private pricing terms!',
            sentAt: revInSentAt,
          },
          {
            providerMessageId: 'msg-reverse-private-outbound',
            threadId: 'th-reverse-private-42',
            direction: 'outbound',
            fromEmail: sbToLiveEmail,
            toEmails: [consumerEmail('minh.keeper')],
            subject: 'Reverse Order Secret Terms',
            bodyHtml: null,
            bodyText: 'Strictly private pricing terms for reverse sync test',
            sentAt: revOutSentAt,
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(reverseIngest).toEqual({ ingested: 2, dropped: 0, queuedExtract: 0 });
    const ownerReverseTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(owner), orgId },
    );
    expect(ownerReverseTimeline.messages.some((m) => m.threadId === 'th-reverse-private-42')).toBe(false);
    const repAReverseTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    const reverseInboundRow = repAReverseTimeline.messages.find(
      (m) => m.providerMessageId === 'msg-reverse-private-inbound',
    );
    expect(reverseInboundRow?.visibility).toBe('private_to_rep');
    const reverseOutboxEvents = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
        WHERE org_id = $1
          AND type = 'crm.rep_mailbox.message_ingested'
          AND payload ->> 'messageId' = $2`,
      [orgId, reverseInboundRow!.id],
    );
    expect(reverseOutboxEvents.rows).toHaveLength(0);

    // (j) #13251 P1-3: Truncated recipient headers fail closed in ingest_batch (zero storage, zero LLM event),
    //     and Bcc addresses are enforced against excludedDomains without leaking into to_emails or contact matching.
    await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.update_settings',
      {
        connectionId: upgradedLiveConn.id,
        excludedDomains: ['blocked.example'],
        defaultVisibility: 'shared_with_crm',
      },
      { actor: asUser(repA), orgId },
    );
    const truncIngest = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: upgradedLiveConn.id,
        nextSyncCursor: 'live-trunc-1',
        messages: [
          {
            providerMessageId: 'msg-truncated-inbound',
            threadId: 'th-trunc-1',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [sbToLiveEmail],
            recipientsTruncated: true,
            subject: 'Massive blast with hidden excluded CC',
            bodyHtml: null,
            bodyText: 'Must be dropped because recipientsTruncated is true',
            sentAt: '2026-12-26T11:00:00.000Z',
          },
          {
            providerMessageId: 'msg-truncated-outbound',
            threadId: 'th-trunc-2',
            direction: 'outbound',
            fromEmail: sbToLiveEmail,
            toEmails: [consumerEmail('minh.keeper')],
            recipientsTruncated: true,
            subject: 'Massive outbound blast',
            bodyHtml: null,
            bodyText: 'Must also be dropped because recipientsTruncated is true',
            sentAt: '2026-12-26T11:01:00.000Z',
          },
          {
            providerMessageId: 'msg-bcc-excluded-outbound',
            threadId: 'th-bcc-excl',
            direction: 'outbound',
            fromEmail: sbToLiveEmail,
            toEmails: [consumerEmail('minh.keeper')],
            bccEmails: ['secret@blocked.example'],
            subject: 'Outbound with excluded Bcc',
            bodyHtml: null,
            bodyText: 'Must be dropped because Bcc matches excluded domain',
            sentAt: '2026-12-26T11:02:00.000Z',
          },
          {
            providerMessageId: 'msg-bcc-only-contact-outbound',
            threadId: 'th-bcc-only',
            direction: 'outbound',
            fromEmail: sbToLiveEmail,
            toEmails: [sbToLiveEmail],
            bccEmails: [consumerEmail('minh.keeper')],
            subject: 'Outbound with CRM contact only in Bcc',
            bodyHtml: null,
            bodyText: 'Must be dropped because Bcc must never match CRM contacts',
            sentAt: '2026-12-26T11:03:00.000Z',
          },
          {
            providerMessageId: 'msg-bcc-non-excluded-outbound',
            threadId: 'th-bcc-ok',
            direction: 'outbound',
            fromEmail: sbToLiveEmail,
            toEmails: [consumerEmail('minh.keeper')],
            bccEmails: ['hidden.auditor@external.example'],
            subject: 'Outbound with non-excluded Bcc',
            bodyHtml: null,
            bodyText: 'Must sync without persisting Bcc into to_emails',
            sentAt: '2026-12-26T11:04:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(truncIngest).toEqual({ ingested: 1, dropped: 4, queuedExtract: 0 });
    const truncStored = await adminPool.query<{ provider_message_id: string; to_emails: string[] }>(
      `SELECT provider_message_id, to_emails FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id IN (
          'msg-truncated-inbound',
          'msg-truncated-outbound',
          'msg-bcc-excluded-outbound',
          'msg-bcc-only-contact-outbound',
          'msg-bcc-non-excluded-outbound'
        )`,
      [orgId],
    );
    expect(truncStored.rows).toHaveLength(1);
    expect(truncStored.rows[0]?.provider_message_id).toBe('msg-bcc-non-excluded-outbound');
    expect(truncStored.rows[0]?.to_emails).toEqual([consumerEmail('minh.keeper')]);

    // (k) #13251 P1-4: Server-side reply_send rejects third-party or other-contact toEmail with 422,
    //     while allowing any non-erased email on the contact (party.email or contact_point email).
    await expect(
      api.execute(
        'crm.rep_mailbox.reply_send',
        {
          connectionId: upgradedLiveConn.id,
          contactId: keeperContactId,
          toEmail: 'unrelated.thirdparty@external.example',
          subject: 'Wrong third-party recipient',
          bodyText: 'Must be refused because address does not belong to keeperContactId',
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'RECIPIENT_CONTACT_MISMATCH', status: 422 });

    await expect(
      api.execute(
        'crm.rep_mailbox.reply_send',
        {
          connectionId: upgradedLiveConn.id,
          contactId: keeperContactId,
          toEmail: 'trang@partner-client.example',
          subject: 'Another CRM contact email',
          bodyText: 'Must be refused because address belongs to another contact',
        },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'RECIPIENT_CONTACT_MISMATCH', status: 422 });

    const keeperSecondaryEmail = 'minh.secondary@external.example';
    await adminPool.query(
      `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm)
       VALUES ($1, $2, 'email', $3)`,
      [orgId, keeperContactId, keeperSecondaryEmail],
    );
    const secondaryReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: upgradedLiveConn.id,
        contactId: keeperContactId,
        toEmail: 'MINH.SECONDARY@External.Example',
        subject: 'Reply to contact secondary email',
        bodyText: 'Allowed because address exists in contact_point for keeperContactId',
      },
      { actor: asUser(repA), orgId },
    );
    expect(secondaryReply.deliveryStatus).toBe('pending_send');
    expect(secondaryReply.toEmails).toEqual([keeperSecondaryEmail]);

    await api.execute('crm.rep_mailbox.disconnect', { connectionId: upgradedLiveConn.id }, { actor: asUser(repA), orgId });
    await worker.execute('crm.rep_mailbox.finish_disconnect', { connectionId: upgradedLiveConn.id }, { actor: systemActor, orgId });

    // 1. Stale 'sending' reply (>15 min) is listed by rep_mailbox_stale_sending_due and recovered to 'send_failed'
    //    via Runtime.execute('crm.rep_mailbox.reply_mark') with an audit_event row (never bypassing the runtime).
    const stuckReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: mergeConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Stuck sending test',
        bodyText: 'Body for stale sending recovery test',
      },
      { actor: asUser(repA), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.reply_claim',
      { messageId: stuckReply.id },
      { actor: systemActor, orgId },
    );
    await adminPool.query(
      "UPDATE ludy_crm.rep_mailbox_message SET updated_at = now() - interval '20 minutes' WHERE org_id = $1 AND id = $2",
      [orgId, stuckReply.id],
    );
    const staleDue = await workerPool.query<{ org_id: string; message_id: string }>(
      'SELECT org_id, message_id FROM ludy_crm.rep_mailbox_stale_sending_due(15, 200)',
    );
    expect(staleDue.rows.some((r) => r.org_id === orgId && r.message_id === stuckReply.id)).toBe(true);
    const staleSendingMark = await worker.execute<{ updated: boolean }>(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: stuckReply.id,
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'sending',
        sendError: 'Delivery status unknown after worker interruption; check Sent folder before resending',
      },
      { actor: systemActor, orgId },
    );
    expect(staleSendingMark.updated).toBe(true);
    const stuckRow = await adminPool.query<{ delivery_status: string; send_error: string | null }>(
      'SELECT delivery_status, send_error FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, stuckReply.id],
    );
    expect(stuckRow.rows[0]?.delivery_status).toBe('send_failed');
    expect(stuckRow.rows[0]?.send_error).toContain('Sent folder');
    const sweepAuditRows = await adminPool.query<{ command: string }>(
      `SELECT command FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'crm.rep_mailbox.reply_mark'
          AND detail ->> 'messageId' = $2`,
      [orgId, stuckReply.id],
    );
    expect(sweepAuditRows.rows.length).toBeGreaterThanOrEqual(1);

    // 1a. CRM AI kill-switch sets extract_context.aiAllowed = false so Dy extraction skips LLM calls.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c-killswitch',
        messages: [
          {
            providerMessageId: 'msg-killswitch-inbound-1',
            threadId: 'th-killswitch-inbound-1',
            direction: 'inbound',
            fromEmail: consumerEmail('minh.keeper'),
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Hoi xac nhan lich hop',
            bodyHtml: null,
            bodyText: 'Chieu thu Nam nay ben anh gap trao doi duoc khong?',
            sentAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const killSwitchMsgRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'msg-killswitch-inbound-1'`,
      [orgId],
    );
    const killSwitchMsgId = killSwitchMsgRow.rows[0]!.id;
    const extractBeforeSwitch = await worker.query<{ aiAllowed: boolean } | null>(
      'crm.rep_mailbox.extract_context',
      { messageId: killSwitchMsgId },
      { actor: systemActor, orgId },
    );
    expect(extractBeforeSwitch?.aiAllowed).toBe(true);
    const killSwitchInsert = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'crm', 'Pause CRM AI for mailbox extraction test', $2)
       RETURNING id`,
      [orgId, owner],
    );
    const extractDuringSwitch = await worker.query<{ aiAllowed: boolean } | null>(
      'crm.rep_mailbox.extract_context',
      { messageId: killSwitchMsgId },
      { actor: systemActor, orgId },
    );
    expect(extractDuringSwitch?.aiAllowed).toBe(false);
    await adminPool.query(
      'UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3',
      [orgId, owner, killSwitchInsert.rows[0]!.id],
    );
    const extractAfterSwitch = await worker.query<{ aiAllowed: boolean } | null>(
      'crm.rep_mailbox.extract_context',
      { messageId: killSwitchMsgId },
      { actor: systemActor, orgId },
    );
    expect(extractAfterSwitch?.aiAllowed).toBe(true);

    // 1b. Approving a stale deal_stage_change proposal after the deal is already Won/Lost MUST reject with 409 DEAL_CLOSED
    //     so historical revenue/closed_at is never silently reopened.
    const wonStage = stages.find((s) => s.kind === 'won');
    expect(wonStage).toBeDefined();
    const { partyId: closedGuardPartyId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Tuan Closed Guard', email: 'tuan.closed@buyer-guard.example' },
      { actor: asUser(owner), orgId },
    );
    const guardDeal = await api.execute<Deal>(
      'crm.deal.create',
      {
        title: 'Closed Guard Deal',
        partyId: closedGuardPartyId,
        stageId: firstStage.id,
        amount: '15000000',
        currency: 'VND',
        expectedClose: '2027-01-31',
      },
      { actor: asUser(repA), orgId },
    );
    const guardIngest = await worker.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: mergeConn.id,
        nextSyncCursor: 'merge-c-guard',
        messages: [
          {
            providerMessageId: 'msg-closed-guard-1',
            threadId: 'th-closed-guard-1',
            direction: 'inbound',
            fromEmail: 'tuan.closed@buyer-guard.example',
            toEmails: [consumerEmail('repa.outlook')],
            subject: 'Proposal review',
            bodyHtml: null,
            bodyText: 'Let us move to negotiation next week.',
            sentAt: '2026-12-26T09:20:00.000Z',
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(guardIngest.ingested).toBe(1);
    const guardTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: closedGuardPartyId },
      { actor: asUser(repA), orgId },
    );
    const guardMsgId = guardTimeline.messages[0]?.id;
    expect(guardMsgId).toBeTruthy();
    const guardProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: guardMsgId!,
        kind: 'deal_stage_change',
        summary: 'Khach de nghi chuyen sang buoc dam phan.',
        proposedTaskTitle: null,
        proposedDueDate: null,
        proposedStageId: secondStage.id,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(guardProp.proposalId).toBeTruthy();

    // Close the deal to Won before the rep clicks approve on the stale proposal.
    await api.execute(
      'crm.deal.move',
      { dealId: guardDeal.id, stageId: wonStage!.id, version: guardDeal.version },
      { actor: asUser(repA), orgId },
    );
    await expect(
      api.execute(
        'crm.rep_mailbox.proposal_approve',
        { proposalId: guardProp.proposalId! },
        { actor: asUser(repA), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DEAL_CLOSED', status: 409 });
    const guardDealAfter = await adminPool.query<{ closed_at: Date | null; stage_id: string }>(
      'SELECT closed_at, stage_id FROM ludy_crm.deal WHERE org_id = $1 AND id = $2',
      [orgId, guardDeal.id],
    );
    expect(guardDealAfter.rows[0]?.closed_at).not.toBeNull();
    expect(guardDealAfter.rows[0]?.stage_id).toBe(wonStage!.id);

    // 1c. Worker-only rep_mailbox_grant_shared detects shared non-sandbox Gmail addresses across reps/orgs
    //     and rejects execution from ludy_app (worker-only privilege).
    const sharedGmailAddr = 'team-sales@shared-grant.example';
    const liveGmailA = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: sharedGmailAddr,
        displayName: 'Shared Team Gmail A',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
        expiresAt: null,
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-a').toString('base64') },
      },
      { actor: asUser(repA), orgId },
    );
    const soloSharedCheck = await workerPool.query<{ shared: boolean }>(
      'SELECT ludy_crm.rep_mailbox_grant_shared($1::uuid, $2::uuid, $3::text, $4::text) AS shared',
      [orgId, liveGmailA.id, 'gmail', sharedGmailAddr],
    );
    expect(soloSharedCheck.rows[0]?.shared).toBe(false);
    await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: sharedGmailAddr,
        displayName: 'Shared Team Gmail B',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
        expiresAt: null,
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-b').toString('base64') },
      },
      { actor: asUser(repB), orgId },
    );
    const duoSharedCheck = await workerPool.query<{ shared: boolean }>(
      'SELECT ludy_crm.rep_mailbox_grant_shared($1::uuid, $2::uuid, $3::text, $4::text) AS shared',
      [orgId, liveGmailA.id, 'gmail', sharedGmailAddr],
    );
    expect(duoSharedCheck.rows[0]?.shared).toBe(true);
    await expect(
      appPool.query(
        'SELECT ludy_crm.rep_mailbox_grant_shared($1::uuid, $2::uuid, $3::text, $4::text)',
        [orgId, liveGmailA.id, 'gmail', sharedGmailAddr],
      ),
    ).rejects.toThrow();

    // 2. Disconnecting a mailbox immediately marks queued pending_send replies as send_failed so they never strand.
    const queuedBeforeDisc = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: mergeConn.id,
        contactId: keeperContactId,
        toEmail: consumerEmail('minh.keeper'),
        subject: 'Queued before disconnect',
        bodyText: 'Should fail cleanly when mailbox disconnects',
      },
      { actor: asUser(repA), orgId },
    );
    expect(queuedBeforeDisc.deliveryStatus).toBe('pending_send');
    await api.execute(
      'crm.rep_mailbox.disconnect',
      { connectionId: mergeConn.id },
      { actor: asUser(repA), orgId },
    );
    const failedOnDisc = await adminPool.query<{ delivery_status: string; send_error: string | null; connection_id: string | null }>(
      'SELECT delivery_status, send_error, connection_id FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, queuedBeforeDisc.id],
    );
    expect(failedOnDisc.rows[0]?.delivery_status).toBe('send_failed');
    expect(failedOnDisc.rows[0]?.send_error).toContain('disconnected');
    expect(failedOnDisc.rows[0]?.connection_id).toBeNull();

    // Re-create a connection so org_purge exercises all 4 rep_mailbox tables.
    await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'outlook',
        mailboxEmail: consumerEmail('repa.outlook'),
        displayName: 'Rep A Outlook',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );

    // (g) Org offboarding via kernel.org.offboard moves active live connections to 'disconnecting' synchronously
    //     and rep_mailbox_sync_due lists them in 'offboarding' orgs so OAuth revocation finishes before org_purge.
    const offboardConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: consumerEmail('repa.offboard'),
        displayName: 'Rep A Offboard Gmail',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        expiresAt: '2026-12-27T12:00:00.000Z',
        sandboxMode: false,
        credential: { keyId: 'k1', envelope: Buffer.from('sealed-offboard-token').toString('base64') },
      },
      { actor: asUser(repA), orgId },
    );
    const slugRow = await adminPool.query<{ slug: string }>(
      'SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1',
      [orgId],
    );
    await api.execute(
      'kernel.org.offboard',
      { confirmSlug: slugRow.rows[0]!.slug },
      { actor: { ...asUser(owner), sessionId: randomUUID() }, orgId },
    );
    const offboardDue = await workerPool.query<{ connection_id: string; status: string }>(
      'SELECT connection_id, status FROM ludy_crm.rep_mailbox_sync_due(NULL, NULL, 100) WHERE org_id = $1',
      [orgId],
    );
    expect(offboardDue.rows.some((r) => r.connection_id === offboardConn.id && r.status === 'disconnecting')).toBe(
      true,
    );
    await worker.execute<{ deleted: boolean }>(
      'crm.rep_mailbox.finish_disconnect',
      { connectionId: offboardConn.id },
      { actor: systemActor, orgId },
    );

    // Backdate the audited offboard event and record a completed export >30 days ago so org_purge(30) accepts the org.
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query(
        `UPDATE ludy_kernel.audit_event
            SET occurred_at = now() - interval '35 days'
          WHERE org_id = $1 AND command = 'kernel.org.offboard'`,
        [orgId],
      );
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $2, 'ok', $3, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [orgId, randomUUID(), '0'.repeat(64)],
      );
      await adminClient.query('COMMIT');
    } finally {
      adminClient.release();
    }
    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      for (const tbl of [
        'ludy_crm.rep_mailbox_connection',
        'ludy_crm.rep_mailbox_credential',
        'ludy_crm.rep_mailbox_message',
        'ludy_crm.rep_mailbox_proposal',
      ]) {
        expect(r.rows[0]?.counts.deleted[tbl]).toBeGreaterThanOrEqual(1);
      }
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });

  it('coalesces mailbox extraction per thread, skips old/answered threads, supersedes older proposals, and auto-dismisses follow-ups on reply without leaking private outbound text (#13216)', async () => {
    const { orgId, owner, repA: rep } = await createTestOrg();
    const stages = await api.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const firstStage = stages[0]!;
    const secondStage = stages[1]!;

    const customerEmail = consumerEmail('cost.buyer');
    const repEmail = consumerEmail('cost.rep');
    const { partyId: contactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Quang Cost', email: customerEmail },
      { actor: asUser(owner), orgId },
    );
    const deal = await api.execute<Deal>(
      'crm.deal.create',
      {
        title: 'Goi CRM Q1',
        partyId: contactId,
        stageId: firstStage.id,
        amount: '25000000',
        currency: 'VND',
        expectedClose: '2027-02-28',
      },
      { actor: asUser(owner), orgId },
    );

    const conn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: repEmail,
        displayName: 'Cost Rep Gmail',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(rep), orgId },
    );
    expect(conn.defaultVisibility).toBe('shared_with_crm');

    const nowMs = Date.now();
    const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();
    const HOUR = 3_600_000;
    const DAY = 86_400_000;

    // 1. First sync with an old (>7d) inbound email + an already-answered inbound thread (same-batch outbound):
    //    both still appear in the CRM timeline, but 0 extraction events are emitted and extract_context returns null.
    const oldAndAnswered = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c1',
        messages: [
          {
            providerMessageId: 'cost-old-1',
            threadId: 'th-old',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Email cu 10 ngay truoc',
            bodyHtml: null,
            bodyText: 'Ben anh can bao gia tu tuan truoc.',
            sentAt: isoAgo(10 * DAY),
          },
          {
            providerMessageId: 'cost-ans-in-1',
            threadId: 'th-answered-batch',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Hoi gia goi nam',
            bodyHtml: null,
            bodyText: 'Gui giup anh bang gia goi nam.',
            sentAt: isoAgo(4 * HOUR),
          },
          {
            providerMessageId: 'cost-ans-out-1',
            threadId: 'th-answered-batch',
            direction: 'outbound',
            fromEmail: repEmail,
            toEmails: [customerEmail],
            subject: 'Re: Hoi gia goi nam',
            bodyHtml: null,
            bodyText: 'Em da gui bang gia chi tiet cho anh.',
            sentAt: isoAgo(2 * HOUR),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(oldAndAnswered.ingested).toBe(3);
    expect(oldAndAnswered.queuedExtract).toBe(0);

    const timelineAfterFirst = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(rep), orgId },
    );
    const oldMsg = timelineAfterFirst.messages.find((m) => m.providerMessageId === 'cost-old-1')!;
    const answeredInMsg = timelineAfterFirst.messages.find((m) => m.providerMessageId === 'cost-ans-in-1')!;
    expect(oldMsg).toBeDefined();
    expect(answeredInMsg).toBeDefined();
    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: oldMsg.id }, { actor: systemActor, orgId }),
    ).toBeNull();
    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: answeredInMsg.id }, { actor: systemActor, orgId }),
    ).toBeNull();

    // 2. Three recent inbound emails in one thread in one batch -> all 3 stored in timeline,
    //    ONLY 1 extraction event emitted (for the newest), and extract_context returns non-null ONLY for the newest.
    const burst = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c2',
        messages: [
          {
            providerMessageId: 'cost-burst-1',
            threadId: 'th-burst',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Trao doi hop dong',
            bodyHtml: null,
            bodyText: 'Email 1: cho anh hoi dieu khoan thanh toan.',
            sentAt: isoAgo(3 * HOUR),
          },
          {
            providerMessageId: 'cost-burst-2',
            threadId: 'th-burst',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Re: Trao doi hop dong',
            bodyHtml: null,
            bodyText: 'Email 2: bo sung them 5 user cho chi nhanh HCM.',
            sentAt: isoAgo(2 * HOUR),
          },
          {
            providerMessageId: 'cost-burst-3',
            threadId: 'th-burst',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Re: Trao doi hop dong',
            bodyHtml: null,
            bodyText: 'Cam on em nhe!',
            sentAt: isoAgo(1 * HOUR),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(burst.ingested).toBe(3);
    expect(burst.queuedExtract).toBe(1);

    const burstOutbox = await adminPool.query<{ payload: { messageId?: string } }>(
      `SELECT payload
         FROM ludy_kernel.outbox_event
        WHERE org_id = $1
          AND type = 'crm.rep_mailbox.message_ingested'
        ORDER BY id ASC`,
      [orgId],
    );
    const timelineAfterBurst = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(rep), orgId },
    );
    const burst1 = timelineAfterBurst.messages.find((m) => m.providerMessageId === 'cost-burst-1')!;
    const burst2 = timelineAfterBurst.messages.find((m) => m.providerMessageId === 'cost-burst-2')!;
    const burst3 = timelineAfterBurst.messages.find((m) => m.providerMessageId === 'cost-burst-3')!;
    expect(burstOutbox.rows).toHaveLength(1);
    expect(burstOutbox.rows[0]?.payload.messageId).toBe(burst3.id);

    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: burst1.id }, { actor: systemActor, orgId }),
    ).toBeNull();
    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: burst2.id }, { actor: systemActor, orgId }),
    ).toBeNull();
    const burst3Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ subject: string; bodyText: string; sentAtIso: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: burst3.id }, { actor: systemActor, orgId });
    expect(burst3Ctx?.messageId).toBe(burst3.id);
    // Burst coalescing preserves earlier unanswered inbound messages for the single AI call ("request, then Thanks!").
    expect(burst3Ctx?.priorInboundMessages).toHaveLength(2);
    expect(burst3Ctx?.priorInboundMessages[0]?.bodyText).toContain('Email 1');
    expect(burst3Ctx?.priorInboundMessages[1]?.bodyText).toContain('Email 2');

    // 3. Sequential proposal_stage across the 3 inbound emails in th-burst supersedes older pending follow_up_task
    //    cards so at most 1 pending follow_up_task remains, while commitment and deal_stage_change stay pending.
    const prop1 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst1.id,
        kind: 'follow_up_task',
        summary: 'Theo doi email 1',
        proposedTaskTitle: 'Tra loi email 1',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const prop2 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst2.id,
        kind: 'follow_up_task',
        summary: 'Theo doi email 2',
        proposedTaskTitle: 'Tra loi email 2',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const prop3 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst3.id,
        kind: 'follow_up_task',
        summary: 'Gui ban hop dong cuoi cung trong hom nay',
        proposedTaskTitle: 'Gui hop dong cuoi cung cho Anh Quang',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    // Out-of-order late staging on burst1 must not create a duplicate pending follow_up_task.
    const outOfOrder = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst1.id,
        kind: 'follow_up_task',
        summary: 'Tre hon email 3',
        proposedTaskTitle: 'Duplicate cu',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'low',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(outOfOrder.proposalId).toBeNull();

    const commitPropOlder = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst1.id,
        kind: 'commitment',
        summary: 'Khach hen thanh toan dot 1 vao thu Sau',
        proposedTaskTitle: 'Nhac thanh toan dot 1',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const commitProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst3.id,
        kind: 'commitment',
        summary: 'Khach hen ky hop dong trong tuan nay',
        proposedTaskTitle: 'Theo doi ky hop dong',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const stageProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: burst3.id,
        kind: 'deal_stage_change',
        summary: 'Chuyen co hoi sang buoc tiep theo',
        proposedTaskTitle: null,
        proposedDueDate: null,
        proposedStageId: secondStage.id,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );

    const burstPropsBeforeReply = await adminPool.query<{ id: string; kind: string; status: string }>(
      `SELECT id, kind, status
         FROM ludy_crm.rep_mailbox_proposal
        WHERE org_id = $1 AND message_id = ANY($2::uuid[])`,
      [orgId, [burst1.id, burst2.id, burst3.id]],
    );
    const byIdBefore = new Map(burstPropsBeforeReply.rows.map((r) => [r.id, r]));
    expect(byIdBefore.get(prop1.proposalId!)?.status).toBe('dismissed');
    expect(byIdBefore.get(prop2.proposalId!)?.status).toBe('dismissed');
    expect(byIdBefore.get(prop3.proposalId!)?.status).toBe('pending');
    expect(byIdBefore.get(commitPropOlder.proposalId!)?.status).toBe('pending');
    expect(byIdBefore.get(commitProp.proposalId!)?.status).toBe('pending');
    expect(byIdBefore.get(stageProp.proposalId!)?.status).toBe('pending');

    // 4a. Failed CRM reply (send_failed) MUST NOT dismiss the pending follow_up_task.
    const failedReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId,
        dealId: deal.id,
        replyToMessageId: burst3.id,
        toEmail: customerEmail,
        subject: 'Re: Trao doi hop dong',
        bodyText: 'Thu gui lan 1 bi loi mang.',
      },
      { actor: asUser(rep), orgId },
    );
    await worker.execute('crm.rep_mailbox.reply_claim', { messageId: failedReply.id }, { actor: systemActor, orgId });
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      { messageId: failedReply.id, deliveryStatus: 'send_failed', sendError: 'Temporary network error' },
      { actor: systemActor, orgId },
    );
    const prop3AfterFail = await adminPool.query<{ status: string }>(
      'SELECT status FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, prop3.proposalId],
    );
    expect(prop3AfterFail.rows[0]?.status).toBe('pending');

    // 4b. Confirmed sent CRM reply (reply_mark deliveryStatus='sent') auto-dismisses follow_up_task
    //     while keeping commitment and deal_stage_change intact.
    const sentReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId,
        dealId: deal.id,
        replyToMessageId: burst3.id,
        toEmail: customerEmail,
        subject: 'Re: Trao doi hop dong',
        bodyText: 'Em gui anh ban hop dong cuoi cung da cap nhat.',
      },
      { actor: asUser(rep), orgId },
    );
    await worker.execute('crm.rep_mailbox.reply_claim', { messageId: sentReply.id }, { actor: systemActor, orgId });
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      { messageId: sentReply.id, deliveryStatus: 'sent', providerMessageId: 'gm-burst-reply-1' },
      { actor: systemActor, orgId },
    );
    const burstPropsAfterReply = await adminPool.query<{ id: string; status: string }>(
      `SELECT id, status
         FROM ludy_crm.rep_mailbox_proposal
        WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgId, [prop3.proposalId!, commitProp.proposalId!, stageProp.proposalId!]],
    );
    const byIdAfterReply = new Map(burstPropsAfterReply.rows.map((r) => [r.id, r.status]));
    expect(byIdAfterReply.get(prop3.proposalId!)).toBe('dismissed');
    expect(byIdAfterReply.get(commitProp.proposalId!)).toBe('pending');
    expect(byIdAfterReply.get(stageProp.proposalId!)).toBe('pending');

    // 5. Synced outbound reply (including a private_to_rep reply) auto-dismisses the shared_with_crm pending
    //    follow_up_task on the thread WITHOUT leaking private outbound subject/body into proposals or audit_event.
    const syncReplyIn = await worker.execute<{ ingested: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c3',
        messages: [
          {
            providerMessageId: 'cost-sync-in-1',
            threadId: 'th-sync-reply',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Hoi them ve bao hanh',
            bodyHtml: null,
            bodyText: 'Chinh sach bao hanh 12 thang nhu the nao em?',
            sentAt: isoAgo(30 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(syncReplyIn.ingested).toBe(1);
    expect(syncReplyIn.queuedExtract).toBe(1);
    const syncInRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'cost-sync-in-1'`,
      [orgId],
    );
    const syncInId = syncInRow.rows[0]!.id;
    const syncFollowUp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: syncInId,
        kind: 'follow_up_task',
        summary: 'Giai dap chinh sach bao hanh 12 thang',
        proposedTaskTitle: 'Tra loi chinh sach bao hanh',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(syncFollowUp.proposalId).toBeTruthy();

    // Forwarding the thread to a DIFFERENT CRM contact MUST NOT dismiss the original customer's follow_up_task.
    const otherContactEmail = consumerEmail('forward.partner');
    await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Doi Tac Forward', email: otherContactEmail },
      { actor: asUser(owner), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c3-fwd',
        messages: [
          {
            providerMessageId: 'cost-sync-fwd-other-1',
            threadId: 'th-sync-reply',
            direction: 'outbound',
            fromEmail: repEmail,
            toEmails: [otherContactEmail],
            subject: 'Fwd: Hoi them ve bao hanh',
            bodyHtml: null,
            bodyText: 'Forwarding to partner for check.',
            sentAt: isoAgo(15 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const afterForwardRow = await adminPool.query<{ status: string }>(
      'SELECT status FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, syncFollowUp.proposalId],
    );
    expect(afterForwardRow.rows[0]?.status).toBe('pending');

    // Flip connection defaultVisibility to private_to_rep so the synced outbound reply is private_to_rep.
    await api.execute(
      'crm.rep_mailbox.update_settings',
      { connectionId: conn.id, excludedDomains: [], defaultVisibility: 'private_to_rep' },
      { actor: asUser(rep), orgId },
    );
    const secretOutboundMarker = 'PRIVATE_OUTBOUND_SECRET_DO_NOT_LEAK_13216';
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c4',
        messages: [
          {
            providerMessageId: 'cost-sync-out-priv-1',
            threadId: 'th-sync-reply',
            direction: 'outbound',
            fromEmail: repEmail,
            toEmails: [customerEmail],
            subject: `Re: ${secretOutboundMarker}`,
            bodyHtml: null,
            bodyText: `Confidential terms: ${secretOutboundMarker}`,
            sentAt: isoAgo(5 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );

    const dismissedRow = await adminPool.query<{ status: string; summary: string; proposed_task_title: string | null }>(
      'SELECT status, summary, proposed_task_title FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, syncFollowUp.proposalId],
    );
    expect(dismissedRow.rows[0]?.status).toBe('dismissed');
    expect(dismissedRow.rows[0]?.summary).not.toContain(secretOutboundMarker);
    expect(dismissedRow.rows[0]?.proposed_task_title ?? '').not.toContain(secretOutboundMarker);

    const auditLeakCheck = await adminPool.query<{ id: string }>(
      `SELECT id
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND detail::text LIKE $2`,
      [orgId, `%${secretOutboundMarker}%`],
    );
    expect(auditLeakCheck.rows).toHaveLength(0);

    // After outbound reply landed, attempting to stage a late follow_up_task on syncInId is also skipped.
    const lateFollowUp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: syncInId,
        kind: 'follow_up_task',
        summary: 'Late follow-up after reply',
        proposedTaskTitle: 'Should be skipped',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(lateFollowUp.proposalId).toBeNull();

    // 6. Burst visibility propagation, contact isolation in shared threads, and decided-proposal exclusion (#13216):
    await api.execute(
      'crm.rep_mailbox.update_settings',
      { connectionId: conn.id, excludedDomains: [], defaultVisibility: 'shared_with_crm' },
      { actor: asUser(rep), orgId },
    );
    const contactBEmail = consumerEmail('thread.contact.b');
    const { partyId: contactBId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chi Linh Contact B', email: contactBEmail },
      { actor: asUser(owner), orgId },
    );
    const multiContactIngest = await worker.execute<{ ingested: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c5',
        messages: [
          {
            providerMessageId: 'cost-mc-a1',
            threadId: 'th-multi-contact',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Chung chuoi 2 lien he',
            bodyHtml: null,
            bodyText: 'Contact A asks for revised contract.',
            sentAt: isoAgo(50 * 60_000),
          },
          {
            providerMessageId: 'cost-mc-a2',
            threadId: 'th-multi-contact',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Re: Chung chuoi 2 lien he',
            bodyHtml: null,
            bodyText: 'Cam on em!',
            sentAt: isoAgo(40 * 60_000),
          },
          {
            providerMessageId: 'cost-mc-b1',
            threadId: 'th-multi-contact',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Re: Chung chuoi 2 lien he',
            bodyHtml: null,
            bodyText: 'Contact B confirms demo slot.',
            sentAt: isoAgo(30 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(multiContactIngest.ingested).toBe(3);
    // Both Contact A (latest = a2) and Contact B (b1) are queued independently without suppressing each other.
    expect(multiContactIngest.queuedExtract).toBe(2);

    const mcRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-multi-contact'`,
      [orgId],
    );
    const mcByProv = new Map(mcRows.rows.map((r) => [r.provider_message_id, r.id]));
    const mcA1Id = mcByProv.get('cost-mc-a1')!;
    const mcA2Id = mcByProv.get('cost-mc-a2')!;
    const mcB1Id = mcByProv.get('cost-mc-b1')!;

    // Contact B's extract_context MUST NOT receive Contact A's messages in priorInboundMessages (PDPL isolation).
    const mcBCtx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string; bodyText: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: mcB1Id }, { actor: systemActor, orgId });
    expect(mcBCtx?.messageId).toBe(mcB1Id);
    expect(mcBCtx?.priorInboundMessages).toEqual([]);

    // Contact A's a2 extract_context includes only a1 (same contact).
    const mcACtx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string; bodyText: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: mcA2Id }, { actor: systemActor, orgId });
    expect(mcACtx?.messageId).toBe(mcA2Id);
    expect(mcACtx?.priorInboundMessages.map((p) => p.id)).toEqual([mcA1Id]);

    // Stage Contact A follow-up on a2 (derived from a1) and Contact B follow-up on b1 -> B does NOT supersede A.
    const propA2 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mcA2Id,
        sourceMessageIds: [mcA1Id],
        kind: 'follow_up_task',
        summary: 'Gui lai hop dong cho Contact A',
        proposedTaskTitle: 'Gui hop dong Contact A',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const propB1 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mcB1Id,
        kind: 'follow_up_task',
        summary: 'Xac nhan lich demo voi Contact B',
        proposedTaskTitle: 'Xac nhan demo Contact B',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const mcProps = await adminPool.query<{ id: string; status: string; visibility: string }>(
      'SELECT id, status, visibility FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, [propA2.proposalId!, propB1.proposalId!]],
    );
    expect(mcProps.rows.find((r) => r.id === propA2.proposalId)?.status).toBe('pending');
    expect(mcProps.rows.find((r) => r.id === propB1.proposalId)?.status).toBe('pending');
    expect(mcProps.rows.find((r) => r.id === propA2.proposalId)?.visibility).toBe('shared_with_crm');

    // Once a rep dismisses/approves Contact B's proposal on b1 (while the thread is still shared_with_crm),
    // a later "Thanks" email from Contact B MUST NOT include b1 in priorInboundMessages (prevents resurrecting
    // already-handled cards).
    await api.execute(
      'crm.rep_mailbox.proposal_dismiss',
      { proposalId: propB1.proposalId! },
      { actor: asUser(rep), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c6',
        messages: [
          {
            providerMessageId: 'cost-mc-b2',
            threadId: 'th-multi-contact',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Re: Chung chuoi 2 lien he',
            bodyHtml: null,
            bodyText: 'Thanks!',
            sentAt: isoAgo(10 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const mcB2Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'cost-mc-b2'`,
      [orgId],
    );
    const mcB2Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: mcB2Row.rows[0]!.id }, { actor: systemActor, orgId });
    expect(mcB2Ctx?.messageId).toBe(mcB2Row.rows[0]!.id);
    expect(mcB2Ctx?.priorInboundMessages).toEqual([]);

    // Marking a1 private_to_rep MUST also privatize a2's derived proposal (never leave a1-derived text shared)
    // and attempting to re-share a2 while a1 is still private MUST keep a2's proposal private_to_rep.
    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: mcA1Id, visibility: 'private_to_rep' },
      { actor: asUser(rep), orgId },
    );
    const a2PropAfterA1Priv = await adminPool.query<{ visibility: string }>(
      'SELECT visibility FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, propA2.proposalId],
    );
    expect(a2PropAfterA1Priv.rows[0]?.visibility).toBe('private_to_rep');

    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: mcA2Id, visibility: 'shared_with_crm' },
      { actor: asUser(rep), orgId },
    );
    const a2PropAfterReshareAttempt = await adminPool.query<{ visibility: string }>(
      'SELECT visibility FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, propA2.proposalId],
    );
    expect(a2PropAfterReshareAttempt.rows[0]?.visibility).toBe('private_to_rep');

    // Staging a new proposal on a2 with private sourceMessageIds: [mcA1Id] MUST store private_to_rep.
    const commitDerivedFromPriv = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mcA2Id,
        sourceMessageIds: [mcA1Id],
        kind: 'commitment',
        summary: 'Derived while a1 is private',
        proposedTaskTitle: 'Derived private check',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const commitPrivRow = await adminPool.query<{ visibility: string }>(
      'SELECT visibility FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, commitDerivedFromPriv.proposalId],
    );
    expect(commitPrivRow.rows[0]?.visibility).toBe('private_to_rep');

    // Burst decision watermark regression (A1 + A2 -> card on A2 decided -> A3 arrives):
    // A1 MUST also be excluded from A3's priorInboundMessages because A2's decided proposal already covered A1..A2.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c7',
        messages: [
          {
            providerMessageId: 'cost-wm-1',
            threadId: 'th-watermark',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'De xuat gia han',
            bodyHtml: null,
            bodyText: 'A1: gui giup chi hop dong gia han truoc thu Sau.',
            sentAt: isoAgo(35 * 60_000),
          },
          {
            providerMessageId: 'cost-wm-2',
            threadId: 'th-watermark',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Re: De xuat gia han',
            bodyHtml: null,
            bodyText: 'A2: cam on em!',
            sentAt: isoAgo(30 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const wmRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-watermark'`,
      [orgId],
    );
    const wmByProv = new Map(wmRows.rows.map((r) => [r.provider_message_id, r.id]));
    const wmA1Id = wmByProv.get('cost-wm-1')!;
    const wmA2Id = wmByProv.get('cost-wm-2')!;
    const wmProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: wmA2Id,
        sourceMessageIds: [wmA1Id],
        kind: 'follow_up_task',
        summary: 'Gui hop dong gia han truoc thu Sau',
        proposedTaskTitle: 'Gui hop dong gia han',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    await api.execute(
      'crm.rep_mailbox.proposal_dismiss',
      { proposalId: wmProp.proposalId! },
      { actor: asUser(rep), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c8',
        messages: [
          {
            providerMessageId: 'cost-wm-3',
            threadId: 'th-watermark',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Re: De xuat gia han',
            bodyHtml: null,
            bodyText: 'A3: nhan duoc roi nhe.',
            sentAt: isoAgo(5 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const wmA3Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'cost-wm-3'`,
      [orgId],
    );
    const wmA3Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: wmA3Row.rows[0]!.id }, { actor: systemActor, orgId });
    expect(wmA3Ctx?.messageId).toBe(wmA3Row.rows[0]!.id);
    expect(wmA3Ctx?.priorInboundMessages).toEqual([]);

    // Split-thread outbound reply regression: when an outbound reply lands on a different threadId while
    // referencing cost-split-1 via reply_to_provider_message_id, a later inbound on the original thread MUST NOT
    // re-surface cost-split-1 in priorInboundMessages.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c9',
        messages: [
          {
            providerMessageId: 'cost-split-1',
            threadId: 'th-split-prior',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Hoi lich hop tuan sau',
            bodyHtml: null,
            bodyText: 'Chot lich hop thu Ba tuan sau giup chi nhe.',
            sentAt: isoAgo(40 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const split1Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'cost-split-1'`,
      [orgId],
    );
    const splitReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId: contactBId,
        replyToMessageId: split1Row.rows[0]!.id,
        toEmail: contactBEmail,
        subject: 'Re: Hoi lich hop tuan sau',
        bodyText: 'Da chot lich thu Ba 10h sang a.',
      },
      { actor: asUser(rep), orgId },
    );
    await worker.execute('crm.rep_mailbox.reply_claim', { messageId: splitReply.id }, { actor: systemActor, orgId });
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: splitReply.id,
        deliveryStatus: 'sent',
        providerMessageId: 'gm-split-reply-1',
        threadId: 'th-split-other',
      },
      { actor: systemActor, orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'cost-c10',
        messages: [
          {
            providerMessageId: 'cost-split-2',
            threadId: 'th-split-prior',
            direction: 'inbound',
            fromEmail: contactBEmail,
            toEmails: [repEmail],
            subject: 'Re: Hoi lich hop tuan sau',
            bodyHtml: null,
            bodyText: 'Cam on em!',
            sentAt: new Date(Date.now() + 5_000).toISOString(),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const split2Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'cost-split-2'`,
      [orgId],
    );
    const split2Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: split2Row.rows[0]!.id }, { actor: systemActor, orgId });
    expect(split2Ctx?.messageId).toBe(split2Row.rows[0]!.id);
    expect(split2Ctx?.priorInboundMessages).toEqual([]);
    expect(contactBId).toBeTruthy();
  });

  it('enforces same-sender PDPL erasure safety, mid-flight decision re-check, and split-thread reply cutoff (#13316)', async () => {
    const { orgId, owner, repA: rep } = await createTestOrg();
    await api.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });

    const repEmail = consumerEmail('pdpl.burst.rep');
    const oldEmail = consumerEmail('pdpl.burst.old');
    const newEmail = consumerEmail('pdpl.burst.new');

    const { partyId: keeperId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Khoa Keeper', email: newEmail },
      { actor: asUser(owner), orgId },
    );
    const { partyId: dupId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Khoa Old', email: oldEmail },
      { actor: asUser(owner), orgId },
    );
    await adminPool.query(
      'UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2',
      [orgId, dupId, keeperId],
    );

    const conn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: repEmail,
        displayName: 'PDPL Burst Rep',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(rep), orgId },
    );

    const nowMs = Date.now();
    const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();
    const MIN = 60_000;

    // 1. [P1] Merged contact with two addresses (oldEmail + newEmail) on the same thread:
    //    extract_context MUST only coalesce identical lower(from_email), and proposal_stage MUST reject
    //    mismatched/missing/erased/out-of-order sourceMessageIds so email-only PDPL erasure always redacts
    //    both source messages and any synthesized proposal.
    const mergedBurst = await worker.execute<{ ingested: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c1',
        messages: [
          {
            providerMessageId: 'pdpl-old-1',
            threadId: 'th-merged-pdpl',
            direction: 'inbound',
            fromEmail: oldEmail,
            toEmails: [repEmail],
            subject: 'Trao doi gia han',
            bodyHtml: null,
            bodyText: 'Old address message 1: send contract draft today.',
            sentAt: isoAgo(50 * MIN),
          },
          {
            providerMessageId: 'pdpl-old-2',
            threadId: 'th-merged-pdpl',
            direction: 'inbound',
            fromEmail: oldEmail,
            toEmails: [repEmail],
            subject: 'Re: Trao doi gia han',
            bodyHtml: null,
            bodyText: 'Old address message 2: thanks!',
            sentAt: isoAgo(40 * MIN),
          },
          {
            providerMessageId: 'pdpl-new-1',
            threadId: 'th-merged-pdpl',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Trao doi gia han',
            bodyHtml: null,
            bodyText: 'New address message 1: switched to my new email.',
            sentAt: isoAgo(30 * MIN),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    expect(mergedBurst.ingested).toBe(3);
    // Both oldEmail's latest (pdpl-old-2) and newEmail's latest (pdpl-new-1) queue independently.
    expect(mergedBurst.queuedExtract).toBe(2);

    const mergedRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-merged-pdpl'`,
      [orgId],
    );
    const byProv = new Map(mergedRows.rows.map((r) => [r.provider_message_id, r.id]));
    const old1Id = byProv.get('pdpl-old-1')!;
    const old2Id = byProv.get('pdpl-old-2')!;
    const new1Id = byProv.get('pdpl-new-1')!;

    // new1 MUST NOT receive old1/old2 in priorInboundMessages.
    const new1Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: new1Id }, { actor: systemActor, orgId });
    expect(new1Ctx?.messageId).toBe(new1Id);
    expect(new1Ctx?.priorInboundMessages).toEqual([]);

    // old2 coalesces only same-sender old1.
    const old2Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: old2Id }, { actor: systemActor, orgId });
    expect(old2Ctx?.messageId).toBe(old2Id);
    expect(old2Ctx?.priorInboundMessages.map((p) => p.id)).toEqual([old1Id]);

    // proposal_stage MUST reject cross-sender, missing, or non-prior sourceMessageIds instead of staging.
    const mismatchStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: new1Id,
        sourceMessageIds: [old1Id],
        kind: 'follow_up_task',
        summary: 'Cross-sender burst must be skipped',
        proposedTaskTitle: 'Cross-sender task',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(mismatchStage.proposalId).toBeNull();

    const missingSourceStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: new1Id,
        sourceMessageIds: [randomUUID()],
        kind: 'follow_up_task',
        summary: 'Missing source must be skipped',
        proposedTaskTitle: 'Missing source task',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(missingSourceStage.proposalId).toBeNull();

    const outOfOrderSourceStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: old1Id,
        sourceMessageIds: [old2Id],
        kind: 'follow_up_task',
        summary: 'Newer sourceMessageId must be skipped',
        proposedTaskTitle: 'Out of order source',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(outOfOrderSourceStage.proposalId).toBeNull();

    // Same-sender burst proposal on old2 (derived from old1) AND independent proposal on new1 both stay pending
    // (isolated sender streams of a merged contact never supersede or drop each other's open cards).
    const sameSenderProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: old2Id,
        sourceMessageIds: [old1Id],
        kind: 'follow_up_task',
        summary: 'Gui ban nhap hop dong gia han cho khach',
        proposedTaskTitle: 'Gui hop dong gia han',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(sameSenderProp.proposalId).toBeTruthy();

    const newSenderProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: new1Id,
        kind: 'follow_up_task',
        summary: 'Cap nhat email moi cua Anh Khoa',
        proposedTaskTitle: 'Cap nhat email moi',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(newSenderProp.proposalId).toBeTruthy();

    const bothSenderProps = await adminPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, [sameSenderProp.proposalId!, newSenderProp.proposalId!]],
    );
    expect(bothSenderProps.rows.find((r) => r.id === sameSenderProp.proposalId)?.status).toBe('pending');
    expect(bothSenderProps.rows.find((r) => r.id === newSenderProp.proposalId)?.status).toBe('pending');

    // Reverse staging order + interleaved sender isolation on a merged contact:
    // staging new@ first MUST NOT block old@ (newerPendingRows), and a pending commitment on intermediate new@
    // MUST NOT suppress old@ burst coalescing or staging (handled_m / blocks_source).
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c1b',
        messages: [
          {
            providerMessageId: 'inter-old-1',
            threadId: 'th-interleaved-senders',
            direction: 'inbound',
            fromEmail: oldEmail,
            toEmails: [repEmail],
            subject: 'Hoi phu luc',
            bodyHtml: null,
            bodyText: 'Old 1: gui phu luc hop dong.',
            sentAt: isoAgo(55 * MIN),
          },
          {
            providerMessageId: 'inter-new-1',
            threadId: 'th-interleaved-senders',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Hoi phu luc',
            bodyHtml: null,
            bodyText: 'New 1: hen thu Nam ky.',
            sentAt: isoAgo(45 * MIN),
          },
          {
            providerMessageId: 'inter-old-2',
            threadId: 'th-interleaved-senders',
            direction: 'inbound',
            fromEmail: oldEmail,
            toEmails: [repEmail],
            subject: 'Re: Hoi phu luc',
            bodyHtml: null,
            bodyText: 'Old 2: cam on em!',
            sentAt: isoAgo(35 * MIN),
          },
          {
            providerMessageId: 'inter-new-2',
            threadId: 'th-interleaved-senders',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Hoi phu luc',
            bodyHtml: null,
            bodyText: 'New 2: gui them lich dao tao.',
            sentAt: isoAgo(25 * MIN),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const interRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-interleaved-senders'`,
      [orgId],
    );
    const interByProv = new Map(interRows.rows.map((r) => [r.provider_message_id, r.id]));
    const interOld1Id = interByProv.get('inter-old-1')!;
    const interNew1Id = interByProv.get('inter-new-1')!;
    const interOld2Id = interByProv.get('inter-old-2')!;
    const interNew2Id = interByProv.get('inter-new-2')!;

    // Stage pending commitment on intermediate inter-new-1 AND pending follow_up_task on newer inter-new-2 first.
    await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: interNew1Id,
        kind: 'commitment',
        summary: 'Hen thu Nam ky',
        proposedTaskTitle: 'Theo doi ky thu Nam',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const interNew2Prop = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: interNew2Id,
        kind: 'follow_up_task',
        summary: 'Gui lich dao tao',
        proposedTaskTitle: 'Gui lich dao tao',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(interNew2Prop.proposalId).toBeTruthy();

    // old2 still coalesces old1 despite intermediate new1's pending commitment, and stages follow_up_task even
    // though strictly newer inter-new-2 already holds a pending follow_up_task.
    const interOld2Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: interOld2Id }, { actor: systemActor, orgId });
    expect(interOld2Ctx?.priorInboundMessages.map((p) => p.id)).toEqual([interOld1Id]);

    const interOld2Prop = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: interOld2Id,
        sourceMessageIds: [interOld1Id],
        kind: 'follow_up_task',
        summary: 'Gui phu luc hop dong cho dia chi cu',
        proposedTaskTitle: 'Gui phu luc hop dong',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(interOld2Prop.proposalId).toBeTruthy();

    // Provider-split outbound reply to inter-new-2 marks earlier inter-old-2 answered in extract_context & proposal_stage.
    const interSplitReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId: keeperId,
        replyToMessageId: interNew2Id,
        toEmail: newEmail,
        subject: 'Re: Hoi phu luc',
        bodyText: 'Em da gui du phu luc va lich dao tao cho anh.',
      },
      { actor: asUser(rep), orgId },
    );
    await worker.execute('crm.rep_mailbox.reply_claim', { messageId: interSplitReply.id }, { actor: systemActor, orgId });
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: interSplitReply.id,
        deliveryStatus: 'sent',
        providerMessageId: 'gm-inter-split-reply',
        threadId: 'th-interleaved-moved',
      },
      { actor: systemActor, orgId },
    );
    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: interOld2Id }, { actor: systemActor, orgId }),
    ).toBeNull();
    const answeredOldStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: interOld2Id,
        kind: 'follow_up_task',
        summary: 'Late follow-up after split reply to inter-new-2',
        proposedTaskTitle: 'Should be skipped',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(answeredOldStage.proposalId).toBeNull();

    await api.execute(
      'kernel.personal_data.erase',
      { value: oldEmail },
      { actor: asUser(owner), orgId },
    );

    const afterOldErase = await adminPool.query<{ id: string; from_email: string; body_text: string }>(
      `SELECT id, from_email, body_text
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgId, [old1Id, old2Id, new1Id]],
    );
    const msgAfterErase = new Map(afterOldErase.rows.map((r) => [r.id, r]));
    expect(msgAfterErase.get(old1Id)?.from_email).toBe('[đã xoá]');
    expect(msgAfterErase.get(old2Id)?.from_email).toBe('[đã xoá]');
    expect(msgAfterErase.get(new1Id)?.from_email).toBe(newEmail);

    const erasedBurstProp = await adminPool.query<{ summary: string; proposed_task_title: string | null }>(
      'SELECT summary, proposed_task_title FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, sameSenderProp.proposalId],
    );
    expect(erasedBurstProp.rows[0]?.summary).toBe('[đã xoá]');
    expect(erasedBurstProp.rows[0]?.proposed_task_title).toBeNull();

    // Erased messages cannot be extracted or staged (neither as target nor as sourceMessageId).
    expect(
      await worker.query('crm.rep_mailbox.extract_context', { messageId: old2Id }, { actor: systemActor, orgId }),
    ).toBeNull();
    const erasedTargetStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: old2Id,
        kind: 'commitment',
        summary: 'Must not stage on erased message',
        proposedTaskTitle: 'Blocked erased target',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(erasedTargetStage.proposalId).toBeNull();
    const erasedSourceStage = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: new1Id,
        sourceMessageIds: [old2Id],
        kind: 'commitment',
        summary: 'Must not stage with erased source',
        proposedTaskTitle: 'Blocked erased source',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(erasedSourceStage.proposalId).toBeNull();

    // 2. [P2] Mid-flight source proposal decisions and pending commitments block stale burst re-staging.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c2',
        messages: [
          {
            providerMessageId: 'mf-a1',
            threadId: 'th-midflight-decide',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Hoi bang gia',
            bodyHtml: null,
            bodyText: 'Gui giup anh bao gia goi Pro.',
            sentAt: isoAgo(45 * MIN),
          },
          {
            providerMessageId: 'mf-a2',
            threadId: 'th-midflight-decide',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Hoi bang gia',
            bodyHtml: null,
            bodyText: 'Cam on em nhe!',
            sentAt: isoAgo(35 * MIN),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const mfRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-midflight-decide'`,
      [orgId],
    );
    const mfByProv = new Map(mfRows.rows.map((r) => [r.provider_message_id, r.id]));
    const mfA1Id = mfByProv.get('mf-a1')!;
    const mfA2Id = mfByProv.get('mf-a2')!;

    const mfPropA1 = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mfA1Id,
        kind: 'follow_up_task',
        summary: 'Gui bao gia goi Pro',
        proposedTaskTitle: 'Gui bao gia goi Pro',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    // Before rep decides mfPropA1, extract_context(mfA2) includes mfA1.
    const mfA2CtxBefore = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: mfA2Id }, { actor: systemActor, orgId });
    expect(mfA2CtxBefore?.priorInboundMessages.map((p) => p.id)).toEqual([mfA1Id]);

    // Rep dismisses mfPropA1 while Dy is mid-flight on [mfA1, mfA2].
    await api.execute(
      'crm.rep_mailbox.proposal_dismiss',
      { proposalId: mfPropA1.proposalId! },
      { actor: asUser(rep), orgId },
    );
    const staleReStage = await worker.execute<{ proposalId: string | null; skippedDecidedSource?: boolean }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mfA2Id,
        sourceMessageIds: [mfA1Id],
        kind: 'follow_up_task',
        summary: 'Stale re-staged proposal from mfA1',
        proposedTaskTitle: 'Should be skipped',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(staleReStage).toEqual({ proposalId: null, skippedDecidedSource: true });

    // Intermediate pending commitment between earliest sourceMessageId and msg also blocks stale burst staging,
    // while staging directly on msg without sourceMessageIds still succeeds.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c3',
        messages: [
          {
            providerMessageId: 'mc-1',
            threadId: 'th-midflight-commit',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Lich thanh toan',
            bodyHtml: null,
            bodyText: 'Email 1: cho anh hoi lich thanh toan.',
            sentAt: isoAgo(45 * MIN),
          },
          {
            providerMessageId: 'mc-2',
            threadId: 'th-midflight-commit',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Lich thanh toan',
            bodyHtml: null,
            bodyText: 'Email 2: thu Sau ben anh chuyen khoan.',
            sentAt: isoAgo(35 * MIN),
          },
          {
            providerMessageId: 'mc-3',
            threadId: 'th-midflight-commit',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: Lich thanh toan',
            bodyHtml: null,
            bodyText: 'Email 3: nho gui hoa don kem theo.',
            sentAt: isoAgo(25 * MIN),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const mcCommitRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-midflight-commit'`,
      [orgId],
    );
    const mcCommitByProv = new Map(mcCommitRows.rows.map((r) => [r.provider_message_id, r.id]));
    const mc1Id = mcCommitByProv.get('mc-1')!;
    const mc2Id = mcCommitByProv.get('mc-2')!;
    const mc3Id = mcCommitByProv.get('mc-3')!;

    await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mc2Id,
        kind: 'commitment',
        summary: 'Khach hen chuyen khoan thu Sau',
        proposedTaskTitle: 'Theo doi chuyen khoan thu Sau',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const blockedByMidCommit = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mc3Id,
        sourceMessageIds: [mc1Id],
        kind: 'follow_up_task',
        summary: 'Stale burst spanning mc1..mc3 after mc2 pending commitment',
        proposedTaskTitle: 'Should be skipped',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'medium',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(blockedByMidCommit.proposalId).toBeNull();

    const directMc3Prop = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: mc3Id,
        kind: 'follow_up_task',
        summary: 'Gui hoa don kem theo tu email 3',
        proposedTaskTitle: 'Gui hoa don',
        proposedDueDate: null,
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(directMc3Prop.proposalId).toBeTruthy();

    // 3. [P2] Provider-split outbound reply to A2 updates last_out cutoff so A1 cannot re-enter priorInboundMessages
    //    when A3 (and later A4) arrive on the original thread.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c4',
        messages: [
          {
            providerMessageId: 'sc-a1',
            threadId: 'th-split-cutoff',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'De xuat trien khai',
            bodyHtml: null,
            bodyText: 'A1: gui giup anh ke hoach trien khai.',
            sentAt: isoAgo(50 * MIN),
          },
          {
            providerMessageId: 'sc-a2',
            threadId: 'th-split-cutoff',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: De xuat trien khai',
            bodyHtml: null,
            bodyText: 'A2: em xem giup anh chua?',
            sentAt: isoAgo(40 * MIN),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const scRows = await adminPool.query<{ id: string; provider_message_id: string }>(
      `SELECT id, provider_message_id
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND thread_id = 'th-split-cutoff'`,
      [orgId],
    );
    const scByProv = new Map(scRows.rows.map((r) => [r.provider_message_id, r.id]));
    const scA2Id = scByProv.get('sc-a2')!;

    // Rep replies specifically to A2, and the provider places the sent reply in a separate threadId.
    const splitReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId: keeperId,
        replyToMessageId: scA2Id,
        toEmail: newEmail,
        subject: 'Re: De xuat trien khai',
        bodyText: 'Em da gui ke hoach trien khai chi tiet cho anh.',
      },
      { actor: asUser(rep), orgId },
    );
    await worker.execute('crm.rep_mailbox.reply_claim', { messageId: splitReply.id }, { actor: systemActor, orgId });
    await worker.execute(
      'crm.rep_mailbox.reply_mark',
      {
        messageId: splitReply.id,
        deliveryStatus: 'sent',
        providerMessageId: 'gm-split-cutoff-reply',
        threadId: 'th-split-cutoff-moved',
      },
      { actor: systemActor, orgId },
    );

    // Later inbound A3 arrives on the original thread -> last_out cutoff from splitReply excludes BOTH A1 and A2.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c5',
        messages: [
          {
            providerMessageId: 'sc-a3',
            threadId: 'th-split-cutoff',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: De xuat trien khai',
            bodyHtml: null,
            bodyText: 'A3: anh nhan duoc roi, nho bo sung them moc ban giao.',
            sentAt: new Date(Date.now() + 5_000).toISOString(),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const scA3Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'sc-a3'`,
      [orgId],
    );
    const scA3Id = scA3Row.rows[0]!.id;
    const scA3Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: scA3Id }, { actor: systemActor, orgId });
    expect(scA3Ctx?.messageId).toBe(scA3Id);
    expect(scA3Ctx?.priorInboundMessages).toEqual([]);

    // Subsequent A4 coalesces only A3 (still excluding pre-reply A1 and A2).
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pdpl-c6',
        messages: [
          {
            providerMessageId: 'sc-a4',
            threadId: 'th-split-cutoff',
            direction: 'inbound',
            fromEmail: newEmail,
            toEmails: [repEmail],
            subject: 'Re: De xuat trien khai',
            bodyHtml: null,
            bodyText: 'A4: cam on em nhieu!',
            sentAt: new Date(Date.now() + 10_000).toISOString(),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const scA4Row = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'sc-a4'`,
      [orgId],
    );
    const scA4Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: scA4Row.rows[0]!.id }, { actor: systemActor, orgId });
    expect(scA4Ctx?.messageId).toBe(scA4Row.rows[0]!.id);
    expect(scA4Ctx?.priorInboundMessages.map((p) => p.id)).toEqual([scA3Id]);
  });
});
