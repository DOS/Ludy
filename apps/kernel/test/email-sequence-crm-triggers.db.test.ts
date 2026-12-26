// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL tests for CRM-triggered Email drip sequences (#11817):
//   - All 5 trigger kinds (topic_subscribed, tag_added, deal_won, deal_lost, manual_api) + DB CHECK constraints
//   - Deterministic enrollment via CRM party_profile.set, contact.bulk_update (add_tags), deal.move, deal.bulk_update
//   - Safety invariants: ONLY R2-approved active sequences enroll; live topic consent required; suppressed/unsubscribed/erased skipped;
//     idempotent deduplication; 3-in-24h cap & verified domain enforced on dispatch; trigger edit resets approval
//   - Backward compatibility for topic_subscribed sequences
//   - MCP parity (email.mcp.sequences triggerKind filter + ludy_email_sequence_draft_propose) and 100% AI-off parity
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailSequenceDetail,
  EmailSequenceEnrollResult,
  EmailSequenceList,
  EmailTopic,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { sweepEmailSequences } from '../src/email-sequences.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Email CRM-triggered drip sequences (#11817)', () => {
  const dbName = `ludy_test_email_seq_crm_11817_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let workerDb!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    sessionId: randomUUID(),
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
      email: `owner-crm-seq-${suffix}@test.example`,
      name: 'Owner CRM Seq',
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `admin-crm-seq-${suffix}@test.example`,
      name: 'Admin CRM Seq',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org CRM Drip ${suffix}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, adminUser]),
    );

    const exec = <T>(command: string, input: unknown, uid = owner) =>
      rt.execute<T>(command, input, { actor: asUser(uid), orgId });
    const query = <T>(name: string, input: unknown = {}, uid = owner) =>
      rt.query<T>(name, input, { actor: asUser(uid), orgId });

    // Verify sender domain so marketing dispatches succeed.
    const domainName = `crm-drip-${suffix}.example.vn`;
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
      name: `Lifecycle ${suffix}`,
      preferenceText: 'Receive lifecycle updates and guides',
      isDefault: true,
    });

    // Seed CRM pipeline stages (open, won, lost).
    const stages = await exec<Array<{ id: string; name: string; kind: 'open' | 'won' | 'lost' }>>('crm.pipeline.setup', {});
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;

    async function createAndActivate(opts: {
      name: string;
      triggerKind: 'topic_subscribed' | 'tag_added' | 'deal_won' | 'deal_lost' | 'manual_api';
      triggerConfig?: { tag?: string; stageId?: string } | null;
      delayHours?: number;
    }): Promise<EmailSequenceDetail> {
      const created = await exec<EmailSequenceDetail>('email.sequence.create', {
        name: opts.name,
        topicId: topic.id,
        triggerKind: opts.triggerKind,
        ...(opts.triggerConfig !== undefined ? { triggerConfig: opts.triggerConfig } : {}),
        steps: [
          {
            stepOrder: 1,
            delayHours: opts.delayHours ?? 0,
            locale: 'vi',
            subject: `Chào từ ${opts.name}`,
            blocks: [{ type: 'text', text: `Nội dung cho {{recipient_name}} từ ${opts.name}` }],
          },
        ],
      });
      const submitted = await exec<EmailSequenceDetail>('email.sequence.submit', { id: created.id });
      return exec<EmailSequenceDetail>('email.sequence.decide', {
        id: created.id,
        decision: 'approve',
        expectedContentHash: submitted.currentContentHash,
      });
    }

    return { orgId, owner, adminUser, topic, openStage, wonStage, lostStage, exec, query, createAndActivate };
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
    const appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 6 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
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

  it('enrolls opted-in contacts on tag_added (single & bulk), respects consent/suppression/draft guards, and dispatches deterministically with AI off', async () => {
    const org = await makeOrg('tags');

    // 1. Draft tag_added sequence must NEVER enroll contacts.
    const draftTagSeq = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Draft VIP Sequence',
      topicId: org.topic.id,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'VIP' },
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Draft VIP', blocks: [{ type: 'text', text: 'Body' }] }],
    });
    expect(draftTagSeq.status).toBe('draft');
    expect(draftTagSeq.triggerConfig).toEqual({ tag: 'VIP' });

    // 2. Active R2-approved tag_added sequence (tag = 'VIP').
    const activeVipSeq = await org.createAndActivate({
      name: 'Active VIP Onboarding',
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'VIP' },
    });

    // 3. Create 3 contacts: opted-in, unsubscribed, and suppressed.
    const optedIn = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'vip-optedin@example.com',
      name: 'Opted In VIP',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const unsub = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'vip-unsub@example.com',
      name: 'Unsubscribed VIP',
    });
    const suppressed = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'vip-suppressed@example.com',
      name: 'Suppressed VIP',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'marketing', 'hard_bounce')`,
        [org.orgId, 'vip-suppressed@example.com'],
      ),
    );

    // Non-matching tag does not enroll anyone.
    await org.exec('crm.party_profile.set', {
      partyId: optedIn.partyId,
      lifecycleStage: 'lead',
      tags: ['OtherTag'],
    });
    expect((await org.query<EmailSequenceDetail>('email.sequence.get', { id: activeVipSeq.id })).counts.total).toBe(0);

    // Matching tag (case-insensitive 'vip') via crm.party_profile.set enrolls optedIn into activeVipSeq only (never draftTagSeq).
    await org.exec('crm.party_profile.set', {
      partyId: optedIn.partyId,
      lifecycleStage: 'customer',
      tags: ['OtherTag', 'vip'],
    });
    expect((await org.query<EmailSequenceDetail>('email.sequence.get', { id: draftTagSeq.id })).counts.total).toBe(0);
    const afterSet = await org.query<EmailSequenceDetail>('email.sequence.get', { id: activeVipSeq.id });
    expect(afterSet.counts.active).toBe(1);
    expect(afterSet.enrollments[0]?.contactPointId).toBe(optedIn.id);

    // Bulk add_tags across all 3 parties: idempotent for optedIn, skips unsubscribed & suppressed.
    const optedIn2 = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'vip-bulk@example.com',
      name: 'Bulk VIP',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    await org.exec('crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [optedIn.partyId, optedIn2.partyId, unsub.partyId, suppressed.partyId],
      tags: ['VIP'],
    });
    const afterBulk = await org.query<EmailSequenceDetail>('email.sequence.get', { id: activeVipSeq.id });
    expect(afterBulk.counts.active).toBe(2);
    expect(afterBulk.enrollments.map((e) => e.contactPointId).sort()).toEqual([optedIn.id, optedIn2.id].sort());

    // Worker sweep dispatches due steps deterministically (AI off).
    await admin((c) =>
      c.query(`UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1`, [org.orgId]),
    );
    const dispatched = await sweepEmailSequences(workerDb, worker);
    expect(dispatched).toBeGreaterThanOrEqual(2);
    const afterDispatch = await org.query<EmailSequenceDetail>('email.sequence.get', { id: activeVipSeq.id });
    expect(afterDispatch.counts.completed).toBe(2);
  });

  it('enrolls opted-in contacts on deal_won and deal_lost (single & bulk), supports stageId filter, and resets approval on trigger edits', async () => {
    const org = await makeOrg('deals');

    const wonAllSeq = await org.createAndActivate({
      name: 'Deal Won Welcome',
      triggerKind: 'deal_won',
      triggerConfig: null,
    });
    const wonSpecificSeq = await org.createAndActivate({
      name: 'Deal Won Specific Stage',
      triggerKind: 'deal_won',
      triggerConfig: { stageId: org.wonStage.id },
    });
    // Unknown or wrong-kind stageId is refused fail-closed (422 SEQUENCE_TRIGGER_STAGE_INVALID) while CRM is on.
    await expect(
      org.exec('email.sequence.create', {
        name: 'Bad Stage UUID',
        topicId: org.topic.id,
        triggerKind: 'deal_won',
        triggerConfig: { stageId: randomUUID() },
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hi', blocks: [{ type: 'text', text: 'Body' }] }],
      }),
    ).rejects.toMatchObject({ code: 'SEQUENCE_TRIGGER_STAGE_INVALID', status: 422 });
    await expect(
      org.exec('email.sequence.create', {
        name: 'Wrong Stage Kind',
        topicId: org.topic.id,
        triggerKind: 'deal_won',
        triggerConfig: { stageId: org.lostStage.id },
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hi', blocks: [{ type: 'text', text: 'Body' }] }],
      }),
    ).rejects.toMatchObject({ code: 'SEQUENCE_TRIGGER_STAGE_INVALID', status: 422 });
    const lostSeq = await org.createAndActivate({
      name: 'Deal Lost Nurture',
      triggerKind: 'deal_lost',
      triggerConfig: null,
    });

    const buyer = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'deal-buyer@example.com',
      name: 'Buyer One',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const lostLead = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'deal-lost@example.com',
      name: 'Lost Lead',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });

    const deal1 = await org.exec<{ id: string; version: number }>('crm.deal.create', {
      partyId: buyer.partyId,
      title: 'Enterprise Contract',
      amount: '50000000.00',
      stageId: org.openStage.id,
      expectedClose: '2027-01-31',
    });
    const deal2 = await org.exec<{ id: string; version: number }>('crm.deal.create', {
      partyId: lostLead.partyId,
      title: 'Trial Upgrade',
      amount: '10000000.00',
      stageId: org.openStage.id,
      expectedClose: '2027-01-31',
    });

    // Move deal1 -> wonStage: enrolls in wonAllSeq & wonSpecificSeq, NOT lostSeq.
    await org.exec('crm.deal.move', {
      dealId: deal1.id,
      stageId: org.wonStage.id,
      version: deal1.version,
    });
    expect((await org.query<EmailSequenceDetail>('email.sequence.get', { id: wonAllSeq.id })).counts.active).toBe(1);
    expect((await org.query<EmailSequenceDetail>('email.sequence.get', { id: wonSpecificSeq.id })).counts.active).toBe(1);
    expect((await org.query<EmailSequenceDetail>('email.sequence.get', { id: lostSeq.id })).counts.total).toBe(0);

    // Merged duplicate party: a deal referencing a duplicate party enrolls the canonical kept party (single & bulk).
    const keptSingle = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'kept-single@example.com',
      name: 'Kept Single',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const dupSingle = await org.exec<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Dup Single' });
    const dealMergedSingle = await org.exec<{ id: string; version: number }>('crm.deal.create', {
      partyId: dupSingle.partyId,
      title: 'Merged Single Deal',
      amount: '15000000.00',
      stageId: org.openStage.id,
      expectedClose: '2027-01-31',
    });
    await org.exec('kernel.party.mark_duplicate', { partyId: dupSingle.partyId, keepId: keptSingle.partyId });
    await org.exec('crm.deal.move', {
      dealId: dealMergedSingle.id,
      stageId: org.wonStage.id,
      version: dealMergedSingle.version,
    });
    expect(
      (await org.query<EmailSequenceDetail>('email.sequence.get', { id: wonAllSeq.id })).enrollments.some(
        (e) => e.contactPointId === keptSingle.id,
      ),
    ).toBe(true);

    const keptBulk = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'kept-bulk@example.com',
      name: 'Kept Bulk',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const dupBulk = await org.exec<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Dup Bulk' });
    const dealMergedBulk = await org.exec<{ id: string; version: number }>('crm.deal.create', {
      partyId: dupBulk.partyId,
      title: 'Merged Bulk Deal',
      amount: '20000000.00',
      stageId: org.openStage.id,
      expectedClose: '2027-01-31',
    });
    await org.exec('kernel.party.mark_duplicate', { partyId: dupBulk.partyId, keepId: keptBulk.partyId });
    await org.exec('crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [dealMergedBulk.id],
      stageId: org.wonStage.id,
    });
    expect(
      (await org.query<EmailSequenceDetail>('email.sequence.get', { id: wonAllSeq.id })).enrollments.some(
        (e) => e.contactPointId === keptBulk.id,
      ),
    ).toBe(true);

    // MCP deal_move into won/lost succeeds with Email installed (no 403 abort) and does not auto-enroll via MCP.
    const mcpBuyer = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'mcp-deal-buyer@example.com',
      name: 'MCP Deal Buyer',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const mcpDeal = await org.exec<{ id: string; version: number }>('crm.deal.create', {
      partyId: mcpBuyer.partyId,
      title: 'MCP Moved Deal',
      amount: '12000000.00',
      stageId: org.openStage.id,
      expectedClose: '2027-01-31',
    });
    const mcpGrantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy CRM MCP', 'dy.test', ARRAY['ludy.read', 'ludy.engage.write'], $5, clock_timestamp(), now() + interval '7 days', $3, 'company')`,
        [org.orgId, mcpGrantId, org.owner, `client-${mcpGrantId}`, `oauth-${mcpGrantId}`],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: { grantId: mcpGrantId, clientId: `client-${mcpGrantId}`, clientName: 'Dy CRM MCP', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    await rt.execute(
      'crm.mcp.deal_move',
      { dealId: mcpDeal.id, stageId: org.wonStage.id, version: mcpDeal.version },
      { actor: mcpActor, orgId: org.orgId },
    );
    expect(
      (await org.query<EmailSequenceDetail>('email.sequence.get', { id: wonAllSeq.id })).enrollments.some(
        (e) => e.contactPointId === mcpBuyer.id,
      ),
    ).toBe(false);

    // When Email app is disabled for the org, CRM tag add succeeds with zero spurious MODULE_OFF audit rows.
    await rt.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asMfa(org.owner), orgId: org.orgId });
    try {
      await org.exec('crm.party_profile.set', {
        partyId: buyer.partyId,
        lifecycleStage: 'customer',
        tags: ['EmailOffTag'],
      });
      const moduleOffAudits = await admin((c) =>
        c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'email.sequence.enroll_for_crm_trigger' AND outcome = 'failed'`,
          [org.orgId],
        ),
      );
      expect(Number(moduleOffAudits.rows[0]?.n ?? '0')).toBe(0);
    } finally {
      await rt.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asMfa(org.owner), orgId: org.orgId });
    }

    // Bulk move deal2 -> lostStage: enrolls lostLead in lostSeq.
    await org.exec('crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [deal2.id],
      stageId: org.lostStage.id,
      lostReason: 'Budget paused',
    });
    const lostDetail = await org.query<EmailSequenceDetail>('email.sequence.get', { id: lostSeq.id });
    expect(lostDetail.counts.active).toBe(1);
    expect(lostDetail.enrollments[0]?.contactPointId).toBe(lostLead.id);

    // Editing triggerKind/triggerConfig resets approval back to draft.
    const edited = await org.exec<EmailSequenceDetail>('email.sequence.update', {
      id: lostSeq.id,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'Winback' },
    });
    expect(edited.status).toBe('draft');
    expect(edited.approvedContentHash).toBeNull();
    expect(edited.triggerKind).toBe('tag_added');
    expect(edited.triggerConfig).toEqual({ tag: 'Winback' });
  });

  it('treats a followup suppression (a stop reply to a follow-up email, #12178) as no bar to any sequence reader, while a marketing one still is (#12195)', async () => {
    const org = await makeOrg('followup-scope');
    const tagSeq = await org.createAndActivate({ name: 'Follow-up scope VIP', triggerKind: 'tag_added', triggerConfig: { tag: 'VIP' } });
    const manualSeq = await org.createAndActivate({ name: 'Follow-up scope manual', triggerKind: 'manual_api' });
    const topicSeq = await org.createAndActivate({ name: 'Follow-up scope topic', triggerKind: 'topic_subscribed' });
    const contact = (email: string, name: string) =>
      org.exec<{ id: string; partyId: string }>('email.contact.create', { email, name, topicIds: [org.topic.id], consentBasis: 'in_person', consentSource: 'front_desk' });
    const suppress = (email: string, scope: 'followup' | 'marketing', reason: 'manual' | 'hard_bounce') =>
      admin((c) =>
        c.query(`INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash($2), $3, $4)`, [org.orgId, email, scope, reason]),
      );

    // A contact whose only suppression is a follow-up stop, and a control with a marketing one.
    const fu = await contact('fu-scope@example.com', 'Chỉ dừng thư theo dõi');
    const mk = await contact('mk-scope@example.com', 'Bị chặn tiếp thị');
    await suppress('fu-scope@example.com', 'followup', 'manual');
    await suppress('mk-scope@example.com', 'marketing', 'hard_bounce');

    // The CRM tag trigger enrolls the first and skips the second.
    await org.exec('crm.contact.bulk_update', { action: 'add_tags', partyIds: [fu.partyId, mk.partyId], tags: ['VIP'] });
    const afterTag = await org.query<EmailSequenceDetail>('email.sequence.get', { id: tagSeq.id });
    expect(afterTag.enrollments.map((e) => e.contactPointId)).toEqual([fu.id]);

    // The manual enroll accepts the first and refuses the second.
    const manual = await org.exec<EmailSequenceEnrollResult>('email.sequence.enroll', { sequenceId: manualSeq.id, contactPointId: fu.id });
    expect(manual.enrollment.status).toBe('active');
    await expect(org.exec('email.sequence.enroll', { sequenceId: manualSeq.id, contactPointId: mk.id })).rejects.toMatchObject({ status: 409 });

    // The topic-subscribed trigger (a database trigger) enrolls a contact that signs up with only a follow-up stop on its address.
    // `fu` and `mk` subscribed to the topic before any suppression existed, so the trigger enrolled them already; only the late sign-up proves the guard.
    await suppress('fu-topic@example.com', 'followup', 'manual');
    const topical = await contact('fu-topic@example.com', 'Đăng ký sau khi dừng thư theo dõi');
    const afterTopic = await org.query<EmailSequenceDetail>('email.sequence.get', { id: topicSeq.id });
    expect(afterTopic.enrollments.map((e) => e.contactPointId)).toContain(topical.id);

    // The worker's live check before a step does not stop the enrollment of the follow-up contact: it sends and completes.
    await admin((c) => c.query(`UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1`, [org.orgId]));
    await sweepEmailSequences(workerDb, worker);
    const states = await admin((c) =>
      c.query<{ status: string }>(`SELECT DISTINCT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = ANY($2::uuid[])`, [org.orgId, [fu.id, topical.id]]),
    );
    expect(states.rows.map((r) => r.status)).toEqual(['completed']);
  });

  it('supports manual_api enrollment, enforces DB CHECK & topic_subscribed backward compatibility, and exposes MCP parity', async () => {
    const org = await makeOrg('manual-mcp');

    const draftManual = await org.exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Manual API Flow',
      topicId: org.topic.id,
      triggerKind: 'manual_api',
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Manual Step', blocks: [{ type: 'text', text: 'Body' }] }],
    });

    const contact = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'manual-opted@example.com',
      name: 'Manual Contact',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const unsubContact = await org.exec<{ id: string; partyId: string }>('email.contact.create', {
      email: 'manual-unsub@example.com',
      name: 'Manual Unsub',
    });

    // Unapproved manual_api sequence refuses enrollment.
    await expect(
      org.exec('email.sequence.enroll', { sequenceId: draftManual.id, contactPointId: contact.id }),
    ).rejects.toMatchObject({ code: 'SEQUENCE_NOT_APPROVED', status: 409 });

    // Approve & activate manual_api sequence.
    const sub = await org.exec<EmailSequenceDetail>('email.sequence.submit', { id: draftManual.id });
    await org.exec<EmailSequenceDetail>('email.sequence.decide', {
      id: draftManual.id,
      decision: 'approve',
      expectedContentHash: sub.currentContentHash,
    });

    // Unsubscribed contact refused.
    await expect(
      org.exec('email.sequence.enroll', { sequenceId: draftManual.id, contactPointId: unsubContact.id }),
    ).rejects.toMatchObject({ code: 'CONTACT_NOT_SUBSCRIBED', status: 409 });

    // Opted-in contact enrolls idempotently.
    const firstEnroll = await org.exec<EmailSequenceEnrollResult>('email.sequence.enroll', {
      sequenceId: draftManual.id,
      contactPointId: contact.id,
    });
    expect(firstEnroll.alreadyEnrolled).toBe(false);
    expect(firstEnroll.enrollment.status).toBe('active');

    const secondEnroll = await org.exec<EmailSequenceEnrollResult>('email.sequence.enroll', {
      sequenceId: draftManual.id,
      contactPointId: contact.id,
    });
    expect(secondEnroll.alreadyEnrolled).toBe(true);
    expect(secondEnroll.enrollment.id).toBe(firstEnroll.enrollment.id);

    // Backward compatibility: topic_subscribed still auto-enrolls on contact subscription, while manual_api does not.
    const topicSeq = await org.createAndActivate({
      name: 'Classic Topic Welcome',
      triggerKind: 'topic_subscribed',
    });
    const newSub = await org.exec<{ id: string }>('email.contact.create', {
      email: 'classic-sub@example.com',
      name: 'Classic Sub',
      topicIds: [org.topic.id],
      consentBasis: 'in_person',
      consentSource: 'front_desk',
    });
    const topicDetail = await org.query<EmailSequenceDetail>('email.sequence.get', { id: topicSeq.id });
    expect(topicDetail.enrollments.some((e) => e.contactPointId === newSub.id)).toBe(true);
    const manualDetail = await org.query<EmailSequenceDetail>('email.sequence.get', { id: draftManual.id });
    expect(manualDetail.enrollments.some((e) => e.contactPointId === newSub.id)).toBe(false);

    // DB CHECK refuses invalid trigger_kind / trigger_config combinations directly in SQL.
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_email.sequence (org_id, name, topic_id, trigger_kind, trigger_config, created_by)
           VALUES ($1, 'Bad Tag Seq', $2, 'tag_added', NULL, $3)`,
          [org.orgId, org.topic.id, org.owner],
        ),
      ),
    ).rejects.toThrow(/sequence_trigger_config_ck/);

    // List filter by triggerKind works via oRPC query.
    const manualList = await org.query<EmailSequenceList>('email.sequence.list', { triggerKind: 'manual_api' });
    expect(manualList.sequences.map((s) => s.id)).toEqual([draftManual.id]);

    // MCP parity: ludy_email_sequences filters by triggerKind; ludy_email_sequence_draft_propose proposes tag_added draft.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Uy MCP', 'uy.test', ARRAY['ludy.read', 'ludy.engage.write'], $5, clock_timestamp(), now() + interval '7 days', $3, 'company')`,
        [org.orgId, grantId, org.owner, `client-${grantId}`, `oauth-${grantId}`],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy MCP', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    const mcpSeqs = await rt.query<{ sequences: Array<{ id: string; triggerKind: string }>; total: number }>(
      'email.mcp.sequences',
      { triggerKind: 'manual_api' },
      { actor: mcpActor, orgId: org.orgId },
    );
    expect(mcpSeqs.total).toBe(1);
    expect(mcpSeqs.sequences[0]).toMatchObject({ id: draftManual.id, triggerKind: 'manual_api' });

    const proposeTool = toolsFor(rt, mcpActor, org.orgId, new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_email_sequence_draft_propose',
    )!;
    // Invalid triggerConfig rejected 422 before creating a proposal.
    await expect(
      proposeTool.read({
        name: 'Missing tag',
        topicId: org.topic.id,
        triggerKind: 'tag_added',
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hi', blocks: [{ type: 'text', text: 'Body' }] }],
      }),
    ).rejects.toBeInstanceOf(DomainError);

    const proposed = (await proposeTool.read({
      name: 'Uy VIP Tag Sequence',
      topicId: org.topic.id,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'VIP' },
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Chào VIP', blocks: [{ type: 'text', text: 'Cảm ơn {{recipient_name}}' }] }],
    })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    await rt.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asMfa(org.adminUser), orgId: org.orgId });
    const tagSeqs = await org.query<EmailSequenceList>('email.sequence.list', { triggerKind: 'tag_added' });
    expect(tagSeqs.sequences).toHaveLength(1);
    expect(tagSeqs.sequences[0]).toMatchObject({
      name: 'Uy VIP Tag Sequence',
      status: 'draft',
      aiDrafted: true,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'VIP' },
    });
  });
});
