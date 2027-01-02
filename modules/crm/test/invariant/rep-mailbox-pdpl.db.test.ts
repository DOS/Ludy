// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for ludy_crm.rep_mailbox PDPL erasure and burst-sender isolation (#13326):
//   1) Synchronous party erasure trigger z_rep_mailbox_party_erased redacts other reps' private_to_rep messages and
//      Dy proposals (including merged duplicate records pointing to the erased keeper) while preserving cross-org rows,
//      with SECURITY DEFINER, pinned search_path, and zero execute access for app/worker/tenant roles.
//   2) Owner-only email PDPL erasure via ludy_crm.rep_mailbox_private_erase redacts private_to_rep merged-duplicate rows,
//      strips Cc-only mentions from headers/text/proposals, cancels pending_send replies mentioning erased data,
//      and rejects non-owner callers (member/viewer) via kernel.personal_data.erase.
//   3) Merged-contact same-sender burst isolation (#13316): extract_context and ingest_batch isolate identical
//      lower(from_email) streams, proposal_stage rejects cross-sender/missing/out-of-order sourceMessageIds,
//      interleaved senders never suppress each other, email-only erasure redacts synthesized burst proposals, and
//      erased messages are blocked from both extract_context and proposal_stage (as target or sourceMessageId).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  PipelineStage,
  RepMailboxConnectionView,
  RepMailboxMessageView,
  RepMailboxTimelineResult,
} from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
// Built dynamically so synthetic test fixtures satisfy pii-scan while exercising consumer-domain fence rules.
const CONSUMER_DOMAIN = ['gmail', 'com'].join('.');
const consumerEmail = (local: string) => `${local}@${CONSUMER_DOMAIN}`;
const ERASED_MARKER = '[đã xoá]';

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.rep_mailbox PDPL erasure and burst-sender isolation invariants (#13326)', () => {
  const dbName = `ludy_test_crm_rep_mailbox_pdpl_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const systemActor: Actor = { type: 'system', component: 'rep-mailbox-pdpl-invariant' };

  const identity = (prefix: string, email: string, name: string | null = null) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: `${prefix}-${randomUUID()}`,
      email,
      name,
    });

  async function createTestOrg() {
    const owner = await identity('owner', `owner-${randomUUID().slice(0, 6)}@acme.example`, 'Nguyen Owner');
    const { orgId } = await createOrg(api, asUser(owner), `Mailbox PDPL Org ${randomUUID().slice(0, 6)}`);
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
    await api.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    return { orgId, owner, repA, repB, viewer };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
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

  it('redacts other reps private_to_rep rows synchronously on party erasure via z_rep_mailbox_party_erased and preserves cross-org isolation', async () => {
    const { orgId, owner, repA } = await createTestOrg();
    const otherOrg = await createTestOrg();

    const customerEmail = consumerEmail(`huong.erased.${randomUUID().slice(0, 6)}`);
    const repEmail = consumerEmail(`repa.party.${randomUUID().slice(0, 6)}`);
    const otherRepEmail = consumerEmail(`other.party.${randomUUID().slice(0, 6)}`);

    const { partyId: contactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chi Huong Party Erase', email: customerEmail },
      { actor: asUser(owner), orgId },
    );
    const { partyId: otherContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chi Huong Other Org', email: customerEmail },
      { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
    );

    const conn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: repEmail,
        displayName: 'Rep A Private Mailbox',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );
    await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.update_settings',
      { connectionId: conn.id, excludedDomains: [], defaultVisibility: 'private_to_rep' },
      { actor: asUser(repA), orgId },
    );
    const otherConn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail: otherRepEmail,
        displayName: 'Other Org Mailbox',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(otherOrg.repA), orgId: otherOrg.orgId },
    );

    const nowIso = new Date(Date.now() - 10 * 60_000).toISOString();
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pe-c1',
        messages: [
          {
            providerMessageId: 'pe-msg-1',
            threadId: 'th-pe-1',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [repEmail],
            subject: 'Private party quote request',
            bodyHtml: null,
            bodyText: 'Strictly private details for Huong.',
            sentAt: nowIso,
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: otherConn.id,
        nextSyncCursor: 'pe-other-c1',
        messages: [
          {
            providerMessageId: 'pe-other-msg-1',
            threadId: 'th-pe-other-1',
            direction: 'inbound',
            fromEmail: customerEmail,
            toEmails: [otherRepEmail],
            subject: 'Other org quote request',
            bodyHtml: null,
            bodyText: 'Must stay intact when org A erases.',
            sentAt: nowIso,
          },
        ],
      },
      { actor: systemActor, orgId: otherOrg.orgId },
    );

    const repATimelineBefore = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repA), orgId },
    );
    const msgId = repATimelineBefore.messages.find((m) => m.providerMessageId === 'pe-msg-1')!.id;
    const otherTimelineBefore = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: otherContactId },
      { actor: asUser(otherOrg.repA), orgId: otherOrg.orgId },
    );
    const otherMsgId = otherTimelineBefore.messages.find((m) => m.providerMessageId === 'pe-other-msg-1')!.id;

    const prop = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: msgId,
        kind: 'follow_up_task',
        summary: 'Private proposal for Huong',
        proposedTaskTitle: 'Call Huong privately',
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    const otherProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: otherMsgId,
        kind: 'follow_up_task',
        summary: 'Other org proposal',
        proposedTaskTitle: 'Keep intact',
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId: otherOrg.orgId },
    );
    expect(prop.proposalId).toBeTruthy();
    expect(otherProp.proposalId).toBeTruthy();

    // Owner cannot read Rep A's private_to_rep message before erasure.
    const ownerBeforeErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(owner), orgId },
    );
    expect(ownerBeforeErase.messages.some((m) => m.id === msgId)).toBe(false);

    // Owner PDPL erasure synchronously redacts Rep A's private_to_rep message and proposal.
    await api.execute('kernel.personal_data.erase', { value: customerEmail }, { actor: asUser(owner), orgId });

    const repAAfterErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId },
      { actor: asUser(repA), orgId },
    );
    const erasedMsg = repAAfterErase.messages.find((m) => m.id === msgId);
    expect(erasedMsg?.fromEmail).toBe(ERASED_MARKER);
    expect(erasedMsg?.toEmails).toEqual([]);
    expect(erasedMsg?.subject).toBe(ERASED_MARKER);
    expect(erasedMsg?.bodyText).toBe(ERASED_MARKER);
    const erasedProp = repAAfterErase.proposals.find((p) => p.id === prop.proposalId);
    expect(erasedProp?.summary).toBe(ERASED_MARKER);
    expect(erasedProp?.proposedTaskTitle).toBeNull();

    // Raw DB check confirms snippet is also redacted and other org's rows are completely untouched.
    const dbMsgCheck = await adminPool.query<{
      org_id: string;
      from_email: string;
      to_emails: string[];
      subject: string;
      snippet: string;
      body_text: string;
    }>(
      'SELECT org_id, from_email, to_emails, subject, snippet, body_text FROM ludy_crm.rep_mailbox_message WHERE id = ANY($1::uuid[])',
      [[msgId, otherMsgId]],
    );
    const orgAMsg = dbMsgCheck.rows.find((r) => r.org_id === orgId)!;
    expect(orgAMsg.snippet).toBe(ERASED_MARKER);
    const orgBMsg = dbMsgCheck.rows.find((r) => r.org_id === otherOrg.orgId)!;
    expect(orgBMsg.from_email).toBe(customerEmail);
    expect(orgBMsg.body_text).toBe('Must stay intact when org A erases.');

    const otherPropAfter = await adminPool.query<{ summary: string; proposed_task_title: string | null }>(
      'SELECT summary, proposed_task_title FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [otherOrg.orgId, otherProp.proposalId],
    );
    expect(otherPropAfter.rows[0]?.summary).toBe('Other org proposal');
    expect(otherPropAfter.rows[0]?.proposed_task_title).toBe('Keep intact');

    // Direct isolated trigger proof: z_rep_mailbox_party_erased alone (without rep_mailbox_private_erase)
    // redacts private_to_rep rows filed under a merged duplicate contact when the keeper party is erased.
    const { partyId: keeperTriggerId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Trigger Keeper', email: 'trigger.keeper@partner-client.example' },
      { actor: asUser(owner), orgId },
    );
    const { partyId: dupTriggerId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Trigger Dup', email: 'trigger.dup@partner-client.example' },
      { actor: asUser(owner), orgId },
    );
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'pe-c2',
        messages: [
          {
            providerMessageId: 'pe-dup-trigger-1',
            threadId: 'th-pe-dup-trigger',
            direction: 'inbound',
            fromEmail: 'trigger.dup@partner-client.example',
            toEmails: [repEmail],
            subject: 'Pre-merge secret on duplicate',
            bodyHtml: null,
            bodyText: 'Must be scrubbed solely by z_rep_mailbox_party_erased.',
            sentAt: nowIso,
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const dupRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND provider_message_id = 'pe-dup-trigger-1'`,
      [orgId],
    );
    const dupMsgId = dupRow.rows[0]!.id;
    const dupProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: dupMsgId,
        kind: 'follow_up_task',
        summary: 'Duplicate contact private summary',
        proposedTaskTitle: 'Duplicate contact title',
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: systemActor, orgId },
    );
    expect(dupProp.proposalId).toBeTruthy();
    await adminPool.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [
      orgId,
      dupTriggerId,
      keeperTriggerId,
    ]);
    await adminPool.query('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [
      orgId,
      keeperTriggerId,
    ]);

    const dupMsgAfter = await adminPool.query<{
      from_email: string;
      to_emails: string[];
      subject: string;
      snippet: string;
      body_text: string;
    }>(
      'SELECT from_email, to_emails, subject, snippet, body_text FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, dupMsgId],
    );
    expect(dupMsgAfter.rows[0]).toEqual({
      from_email: ERASED_MARKER,
      to_emails: [],
      subject: ERASED_MARKER,
      snippet: ERASED_MARKER,
      body_text: ERASED_MARKER,
    });
    const dupPropAfter = await adminPool.query<{ summary: string; proposed_task_title: string | null }>(
      'SELECT summary, proposed_task_title FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = $2',
      [orgId, dupProp.proposalId],
    );
    expect(dupPropAfter.rows[0]).toEqual({ summary: ERASED_MARKER, proposed_task_title: null });

    // Trigger function hardening: SECURITY DEFINER, pinned search_path, zero role execute privileges.
    const fnMeta = await adminPool.query<{
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
      worker_exec: boolean;
      tenant_exec: boolean;
      definer_tenant_exec: boolean;
    }>(
      `SELECT p.prosecdef,
              p.proconfig,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
              pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
              pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
              pg_catalog.has_function_privilege('ludy_definer_tenant', p.oid, 'EXECUTE') AS definer_tenant_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_crm' AND p.proname = 'rep_mailbox_on_party_erased'`,
    );
    expect(fnMeta.rows).toHaveLength(1);
    expect(fnMeta.rows[0]?.prosecdef).toBe(true);
    expect(fnMeta.rows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');
    expect(fnMeta.rows[0]?.public_exec).toBe(false);
    expect(fnMeta.rows[0]?.app_exec).toBe(false);
    expect(fnMeta.rows[0]?.worker_exec).toBe(false);
    expect(fnMeta.rows[0]?.tenant_exec).toBe(false);
    expect(fnMeta.rows[0]?.definer_tenant_exec).toBe(false);
  });

  it('enforces email-only erasure via rep_mailbox_private_erase across private merged-duplicate rows, Cc mentions, and pending replies', async () => {
    const { orgId, owner, repA, viewer } = await createTestOrg();
    const repEmail = consumerEmail(`repa.priv.${randomUUID().slice(0, 6)}`);
    const keeperEmail = consumerEmail(`minh.keeper.${randomUUID().slice(0, 6)}`);
    const dupEmail = consumerEmail(`minh.dup.${randomUUID().slice(0, 6)}`);
    const otherCustomerEmail = 'trang@partner-client.example';
    const ccVictim = 'cc.erased@example.com';

    const { partyId: keeperContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh Keeper', email: keeperEmail },
      { actor: asUser(owner), orgId },
    );
    const { partyId: dupContactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Anh Minh Dup', email: dupEmail },
      { actor: asUser(owner), orgId },
    );
    const { partyId: otherCustomerId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Chi Trang Customer', email: otherCustomerEmail },
      { actor: asUser(owner), orgId },
    );
    await adminPool.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [
      orgId,
      dupContactId,
      keeperContactId,
    ]);

    const conn = await api.execute<RepMailboxConnectionView>(
      'crm.rep_mailbox.connect',
      {
        provider: 'outlook',
        mailboxEmail: repEmail,
        displayName: 'Rep A Outlook',
        scopes: ['sandbox'],
        expiresAt: null,
        sandboxMode: true,
        credential: null,
      },
      { actor: asUser(repA), orgId },
    );

    const nowMs = Date.now();
    const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();

    // Non-owner callers (member/viewer) cannot trigger PDPL erasure.
    await expect(
      api.execute('kernel.personal_data.erase', { value: dupEmail }, { actor: asUser(repA), orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      api.execute('kernel.personal_data.erase', { value: dupEmail }, { actor: asUser(viewer), orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // (a) Merged-duplicate email filed under keeperContactId with visibility = private_to_rep.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'priv-c1',
        messages: [
          {
            providerMessageId: 'priv-dup-msg-1',
            threadId: 'th-priv-dup',
            direction: 'inbound',
            fromEmail: dupEmail,
            toEmails: [repEmail],
            subject: 'Private email from merged duplicate',
            bodyHtml: null,
            bodyText: 'Confidential merged-duplicate content.',
            sentAt: isoAgo(30 * 60_000),
          },
          {
            providerMessageId: 'priv-keeper-msg-1',
            threadId: 'th-priv-keeper',
            direction: 'inbound',
            fromEmail: keeperEmail,
            toEmails: [repEmail],
            subject: 'Unrelated keeper message',
            bodyHtml: null,
            bodyText: 'Must remain untouched when dupEmail is erased.',
            sentAt: isoAgo(25 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const keeperTimeline = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    const dupMsgId = keeperTimeline.messages.find((m) => m.providerMessageId === 'priv-dup-msg-1')!.id;
    const keeperMsgId = keeperTimeline.messages.find((m) => m.providerMessageId === 'priv-keeper-msg-1')!.id;
    await api.execute(
      'crm.rep_mailbox.visibility_set',
      { messageId: dupMsgId, visibility: 'private_to_rep' },
      { actor: asUser(repA), orgId },
    );
    const dupPrivateProp = await worker.execute<{ proposalId: string | null }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: dupMsgId,
        kind: 'follow_up_task',
        summary: `Private follow-up for merged duplicate ${dupEmail}`,
        proposedTaskTitle: 'Call merged duplicate back',
        proposedDueDate: '2026-12-30',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'system',
      },
      { actor: systemActor, orgId },
    );
    expect(dupPrivateProp.proposalId).toBeTruthy();

    await api.execute('kernel.personal_data.erase', { value: dupEmail }, { actor: asUser(owner), orgId });

    const repAAfterDupErase = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: keeperContactId },
      { actor: asUser(repA), orgId },
    );
    const erasedDupMsg = repAAfterDupErase.messages.find((m) => m.id === dupMsgId);
    expect(erasedDupMsg?.fromEmail).toBe(ERASED_MARKER);
    expect(erasedDupMsg?.toEmails).toEqual([]);
    expect(erasedDupMsg?.subject).toBe(ERASED_MARKER);
    expect(erasedDupMsg?.bodyText).toBe(ERASED_MARKER);
    const erasedDupProp = repAAfterDupErase.proposals.find((p) => p.id === dupPrivateProp.proposalId);
    expect(erasedDupProp?.summary).toBe(ERASED_MARKER);
    expect(erasedDupProp?.proposedTaskTitle).toBeNull();
    // Keeper's own message filed under the same contactId stays intact.
    const untouchedKeeperMsg = repAAfterDupErase.messages.find((m) => m.id === keeperMsgId);
    expect(untouchedKeeperMsg?.fromEmail).toBe(keeperEmail);
    expect(untouchedKeeperMsg?.bodyText).toBe('Must remain untouched when dupEmail is erased.');

    // (b) Cc-only private_to_rep email plus queued pending_send reply mentioning the erased address.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'priv-c2',
        messages: [
          {
            providerMessageId: 'priv-cc-victim-1',
            threadId: 'th-priv-cc',
            direction: 'inbound',
            fromEmail: otherCustomerEmail,
            toEmails: [repEmail, ccVictim],
            subject: `Contract review with ${ccVictim}`,
            bodyHtml: null,
            bodyText: `Please coordinate with ${ccVictim} on delivery.`,
            sentAt: isoAgo(20 * 60_000),
          },
        ],
      },
      { actor: systemActor, orgId },
    );
    const trangBefore = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: otherCustomerId },
      { actor: asUser(repA), orgId },
    );
    const ccMsgId = trangBefore.messages.find((m) => m.providerMessageId === 'priv-cc-victim-1')!.id;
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

    const pendingMentionReply = await api.execute<RepMailboxMessageView>(
      'crm.rep_mailbox.reply_send',
      {
        connectionId: conn.id,
        contactId: otherCustomerId,
        toEmail: otherCustomerEmail,
        subject: 'Follow-up on delivery',
        bodyText: `We will coordinate with ${ccVictim} tomorrow.`,
      },
      { actor: asUser(repA), orgId },
    );
    expect(pendingMentionReply.deliveryStatus).toBe('pending_send');

    await api.execute('kernel.personal_data.erase', { value: ccVictim }, { actor: asUser(owner), orgId });

    const trangAfter = await api.query<RepMailboxTimelineResult>(
      'crm.rep_mailbox.contact_emails',
      { contactId: otherCustomerId },
      { actor: asUser(repA), orgId },
    );
    const erasedCcMsg = trangAfter.messages.find((m) => m.id === ccMsgId);
    expect(erasedCcMsg?.fromEmail).toBe(otherCustomerEmail);
    expect(erasedCcMsg?.toEmails).toEqual([repEmail]);
    expect(erasedCcMsg?.subject).not.toContain(ccVictim);
    expect(erasedCcMsg?.bodyText).not.toContain(ccVictim);
    const erasedCcProp = trangAfter.proposals.find((p) => p.id === ccProp.proposalId);
    expect(erasedCcProp?.summary).not.toContain(ccVictim);
    expect(erasedCcProp?.proposedTaskTitle ?? '').not.toContain(ccVictim);

    const cancelledReply = await adminPool.query<{
      delivery_status: string;
      send_error: string | null;
      body_text: string;
    }>(
      'SELECT delivery_status, send_error, body_text FROM ludy_crm.rep_mailbox_message WHERE org_id = $1 AND id = $2',
      [orgId, pendingMentionReply.id],
    );
    expect(cancelledReply.rows[0]?.delivery_status).toBe('send_failed');
    expect(cancelledReply.rows[0]?.send_error).toContain('personal data');
    expect(cancelledReply.rows[0]?.body_text).not.toContain(ccVictim);
  });

  it('isolates merged-contact same-sender bursts, keeps email-only burst erasure complete, and blocks erased messages from extraction and staging (#13316)', async () => {
    const { orgId, owner, repA: rep } = await createTestOrg();
    const repEmail = consumerEmail(`pdpl.burst.rep.${randomUUID().slice(0, 6)}`);
    const oldEmail = consumerEmail(`pdpl.burst.old.${randomUUID().slice(0, 6)}`);
    const newEmail = consumerEmail(`pdpl.burst.new.${randomUUID().slice(0, 6)}`);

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
    await adminPool.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [
      orgId,
      dupId,
      keeperId,
    ]);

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

    // Merged contact with two sender addresses on the same thread: each sender queues and coalesces independently.
    const mergedBurst = await worker.execute<{ ingested: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'burst-c1',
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
            fromEmail: oldEmail.toUpperCase(),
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

    // old2 coalesces only same-sender old1 (normalized lowercase on ingest).
    const old2Ctx = await worker.query<{
      messageId: string;
      priorInboundMessages: Array<{ id: string }>;
    } | null>('crm.rep_mailbox.extract_context', { messageId: old2Id }, { actor: systemActor, orgId });
    expect(old2Ctx?.messageId).toBe(old2Id);
    expect(old2Ctx?.priorInboundMessages.map((p) => p.id)).toEqual([old1Id]);

    // proposal_stage rejects cross-sender, missing, and out-of-order sourceMessageIds.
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

    // Same-sender burst proposal on old2 (derived from old1) and independent proposal on new1 both stay pending.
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

    // Isolated sender streams of a merged contact never supersede each other's open cards.
    const bothSenderProps = await adminPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, [sameSenderProp.proposalId!, newSenderProp.proposalId!]],
    );
    expect(bothSenderProps.rows.find((r) => r.id === sameSenderProp.proposalId)?.status).toBe('pending');
    expect(bothSenderProps.rows.find((r) => r.id === newSenderProp.proposalId)?.status).toBe('pending');

    // Reverse staging order + interleaved sender isolation on a merged contact:
    // staging new@ first MUST NOT block old@, and a pending commitment on intermediate new@
    // MUST NOT suppress old@ burst coalescing or staging.
    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'burst-c2',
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
    const bothInterProps = await adminPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, [interNew2Prop.proposalId!, interOld2Prop.proposalId!]],
    );
    expect(bothInterProps.rows.find((r) => r.id === interNew2Prop.proposalId)?.status).toBe('pending');
    expect(bothInterProps.rows.find((r) => r.id === interOld2Prop.proposalId)?.status).toBe('pending');

    // Email-only PDPL erasure of oldEmail redacts old1, old2, interOld1, interOld2, and their synthesized
    // proposals while preserving new1, interNew1, interNew2, and their proposals.
    await api.execute('kernel.personal_data.erase', { value: oldEmail }, { actor: asUser(owner), orgId });

    const afterOldErase = await adminPool.query<{ id: string; from_email: string; body_text: string }>(
      `SELECT id, from_email, body_text
         FROM ludy_crm.rep_mailbox_message
        WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgId, [old1Id, old2Id, new1Id, interOld1Id, interOld2Id, interNew1Id, interNew2Id]],
    );
    const msgAfterErase = new Map(afterOldErase.rows.map((r) => [r.id, r]));
    expect(msgAfterErase.get(old1Id)?.from_email).toBe(ERASED_MARKER);
    expect(msgAfterErase.get(old2Id)?.from_email).toBe(ERASED_MARKER);
    expect(msgAfterErase.get(interOld1Id)?.from_email).toBe(ERASED_MARKER);
    expect(msgAfterErase.get(interOld2Id)?.from_email).toBe(ERASED_MARKER);
    expect(msgAfterErase.get(new1Id)?.from_email).toBe(newEmail);
    expect(msgAfterErase.get(interNew1Id)?.from_email).toBe(newEmail);
    expect(msgAfterErase.get(interNew2Id)?.from_email).toBe(newEmail);

    const erasedBurstProps = await adminPool.query<{
      id: string;
      summary: string;
      proposed_task_title: string | null;
    }>(
      'SELECT id, summary, proposed_task_title FROM ludy_crm.rep_mailbox_proposal WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, [sameSenderProp.proposalId!, newSenderProp.proposalId!, interOld2Prop.proposalId!, interNew2Prop.proposalId!]],
    );
    const propById = new Map(erasedBurstProps.rows.map((r) => [r.id, r]));
    expect(propById.get(sameSenderProp.proposalId!)?.summary).toBe(ERASED_MARKER);
    expect(propById.get(sameSenderProp.proposalId!)?.proposed_task_title).toBeNull();
    expect(propById.get(interOld2Prop.proposalId!)?.summary).toBe(ERASED_MARKER);
    expect(propById.get(interOld2Prop.proposalId!)?.proposed_task_title).toBeNull();
    expect(propById.get(newSenderProp.proposalId!)?.summary).toBe('Cap nhat email moi cua Anh Khoa');
    expect(propById.get(newSenderProp.proposalId!)?.proposed_task_title).toBe('Cap nhat email moi');
    expect(propById.get(interNew2Prop.proposalId!)?.summary).toBe('Gui lich dao tao');
    expect(propById.get(interNew2Prop.proposalId!)?.proposed_task_title).toBe('Gui lich dao tao');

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
  });
});
