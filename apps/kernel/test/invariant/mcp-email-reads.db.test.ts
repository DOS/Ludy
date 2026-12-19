// SPDX-License-Identifier: AGPL-3.0-only
// Database and projection privacy invariants for the six Email MCP reads (#6441, epic #3857, ADR-0051): `email.mcp.senders`, `.templates`, `.topics`, `.audiences`, `.campaigns` and `.campaign_results`.
//   - Projection isolation: each answers exactly its allowlisted keys, every text is one plain line (zero-width and bidi characters dropped), and none leaks a canary planted where it must not leave: a contact's
//     address, a campaign's or template's blocks and reply-to, a segment's typed search, a sender domain's DKIM selector, proof-of-control token and key, or another org's rows.
//   - The results come from the campaign's recipient rows (the mail tables are closed to a sealed MCP context, #3956): counts by outcome and by skip reason, clicks only when the org turned click tracking on.
//   - Gates: a member-bound grant, a plain browser session, a grant without `ludy.read`, a campaign of another org and the Email app switched off are all refused.
// Self-contained invariant suite file: imports only workspace packages, app code under test, and `./fixtures/*`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY = 'CANARY-EMAIL-MCP-6441';
const ZWSP = '​';
const RLO = '‮';
// A character a person cannot see or that breaks the line, but a model reads.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const DKIM_KEY = 'A'.repeat(120);
// Proof-of-control tokens are random per row; generated here so no literal looks like a key.
const VERIFY_TOKEN = randomBytes(16).toString('hex');
const PENDING_TOKEN = randomBytes(16).toString('hex');
const B_TOKEN = randomBytes(16).toString('hex');
const DKIM_SELECTOR = 'canary-selector-6441';

const SENDER_KEYS = ['checkedAt', 'dkimOk', 'dmarcPresent', 'domain', 'failingSince', 'heldElsewhere', 'id', 'spfOk', 'status', 'txtOk', 'verifiedAt'];
const TEMPLATE_KEYS = ['id', 'kind', 'locale', 'name', 'published', 'slot', 'subject', 'updatedAt'];
const TOPIC_KEYS = ['id', 'isDefault', 'name', 'welcomeTemplateId'];
const AUDIENCE_KEYS = ['createdAt', 'description', 'filter', 'id', 'kind', 'memberCount', 'name', 'updatedAt'];
const CAMPAIGN_KEYS = [
  'approvalState',
  'audience',
  'aiDrafted',
  'cancelledAt',
  'createdAt',
  'id',
  'locale',
  'name',
  'pauseReason',
  'pausedAt',
  'queuedCount',
  'revision',
  'scheduledAt',
  'sentAt',
  'skippedCount',
  'startedAt',
  'status',
  'subject',
  'topic',
  'totalRecipients',
  'updatedAt',
].sort();
const CAMPAIGNS_TOP_KEYS = ['campaigns', 'clickTrackingEnabled', 'guard', 'total', 'truncated'];
const RESULTS_KEYS = ['campaignId', 'clickTrackingEnabled', 'name', 'recipients', 'skippedByReason', 'status', 'totalClicks', 'unsubscribed'];
const RECIPIENT_KEYS = ['ambiguous', 'bounced', 'complained', 'delivered', 'failed', 'sent', 'skipped', 'total'];
const SEQUENCE_KEYS = ['activeEnrollmentCount', 'id', 'name', 'status', 'stepCount', 'topicId', 'triggerKind', 'updatedAt'];
const API_MSG_COUNTS_KEYS = ['ambiguous', 'bounced', 'complained', 'delivered', 'failed', 'queued', 'sending', 'sent', 'suppressed', 'total'];
const API_MSG_ITEM_KEYS = ['createdAt', 'errorCode', 'id', 'sentAt', 'status', 'templateKey', 'updatedAt'];

type Row = Record<string, unknown>;

suite('the Email MCP reads: projections and gates (#6441)', () => {
  const dbName = `ludy_test_mcp_email_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime!: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const contactEmails: string[] = [];

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal1' });
  const asMfa = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  async function insertGrant(org: string, userId: string, kind: 'company' | 'member' = 'company', scopes: readonly string[] = ['ludy.read']): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP Client', 'mcp.example.com', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, ${kind === 'member' ? '$3' : 'NULL'})`,
      [org, id, userId, `client-${id}`, scopes, `oauth-${id}`, kind],
    );
    return id;
  }
  const mcpActor = (userId: string, grantId: string, kind: 'company' | 'member' = 'company', scopes: readonly string[] = ['ludy.read']): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: 'client-1', clientName: 'Test MCP Client', scopes, kind },
  });
  const asGrant = async (who: string, org = orgA) => ({ actor: mcpActor(users[who]!, await insertGrant(org, users[who]!, 'company'), 'company'), orgId: org });
  const read = async <T = Row>(name: string, input: unknown = {}, who = 'owner', org = orgA): Promise<T> => runtime.query<T>(name, input, await asGrant(who, org));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('expected a refusal');
  }
  const exec = async <T = Row>(org: string, who: string, command: string, input: unknown): Promise<T> => runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

  async function seedEmail(org: string, who: string, tag: string) {
    const topic = await exec<{ id: string }>(org, who, 'email.topic.create', { name: `Chủ đề ${tag}${ZWSP}`, preferenceText: `Văn bản đồng ý ${CANARY}`, isDefault: true });
    const contacts: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const email = `khach-${tag}-${i}-${CANARY.toLowerCase()}@example.test`.toLowerCase();
      contactEmails.push(email);
      const c = await exec<{ id: string }>(org, who, 'email.contact.create', { email, name: `Khách ${tag} ${i}`, topicIds: [topic.id], consentBasis: 'in_person' });
      contacts.push(c.id);
    }
    const list = await exec<{ id: string }>(org, who, 'email.audience.create', { kind: 'list', name: `Tệp ${tag}${RLO}`, description: `Mô tả ${tag}` });
    await exec(org, who, 'email.audience.members.add', { audienceId: list.id, contactPointIds: contacts });
    const segment = await exec<{ id: string }>(org, who, 'email.audience.create', {
      kind: 'segment',
      name: `Phân khúc ${tag}`,
      filter: { partyKind: 'person', topicId: topic.id, query: `khach-${tag}-${CANARY.toLowerCase()}` },
    });
    const template = await exec<{ template?: { id: string }; id?: string }>(org, who, 'email.template.create', {
      kind: 'campaign',
      name: `Mẫu ${tag}${ZWSP}`,
      subject: `Tiêu đề mẫu ${tag}`,
      blocks: [{ type: 'text', text: `Nội dung mẫu bí mật ${CANARY}` }],
    });
    const campaign = await exec<{ id: string }>(org, who, 'email.campaign.create', {
      name: `Chiến dịch ${tag}${ZWSP} mùa hè`,
      topicId: topic.id,
      audienceId: list.id,
      locale: 'vi',
      fromLocalPart: 'news',
      replyTo: `reply-${CANARY.toLowerCase()}@example.test`,
      subject: `Ưu đãi ${tag}`,
      preheader: `Tóm tắt ${CANARY}`,
      blocks: [{ type: 'text', text: `Thân thư bí mật ${CANARY}` }],
    });
    return { topic: topic.id, contacts, list: list.id, segment: segment.id, template: template.template?.id ?? template.id ?? '', campaign: campaign.id };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'mcp-email-app-pw', ludy_worker: 'mcp-email-worker-pw' }, dbIds);
    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'mcp-email-app-pw'), max: 5 }, dbIds);
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] });
    for (const key of ['owner', 'admin', 'member', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-email-inv', subject: key, email: `${key}@mcp-email.test`, name: `User ${key}` });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong ty Email MCP A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Cong ty Email MCP B')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.admin, users.member]);
    await sqlAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgA]);

    const a = await seedEmail(orgA, 'owner', 'A');
    const b = await seedEmail(orgB, 'foreign', 'ORG-B-CANARY');
    Object.assign(ids, { contactA0: a.contacts[0] as string, topicA: a.topic, listA: a.list, segmentA: a.segment, campaignA: a.campaign, campaignB: b.campaign, templateA: a.template });

    // A second campaign of org A that is only a scheduled one, so the status filter has something to tell apart.
    const second = await exec<{ id: string }>(orgA, 'owner', 'email.campaign.create', {
      name: 'Chiến dịch thứ hai',
      topicId: a.topic,
      audienceId: a.list,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Tiêu đề thứ hai',
      preheader: '',
      blocks: [{ type: 'text', text: 'Nội dung' }],
    });
    ids.campaignA2 = second.id;
    await sqlAdmin("UPDATE ludy_email.campaign SET status = 'approved' WHERE org_id = $1 AND id = $2", [orgA, second.id]);

    // The recipients of campaign A: 2 delivered, 1 bounced, 1 complained, 1 skipped by the 3-in-24-hours rule, 1 failed.
    const statuses: Array<[string, string | null]> = [['delivered', null], ['delivered', null], ['bounced', null], ['complained', null], ['skipped', 'freq_cap_24h'], ['failed', null]];
    for (const [i, [status, reason]] of statuses.entries()) {
      await sqlAdmin('INSERT INTO ludy_email.campaign_recipient (org_id, campaign_id, contact_point_id, status, skip_reason) VALUES ($1, $2, $3, $4, $5)', [orgA, a.campaign, a.contacts[i], status, reason]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_email.campaign_link (org_id, campaign_id, revision, url_sha256, target_url, click_count) VALUES ($1, $2, 1, $3, $4, 7)`,
      [orgA, a.campaign, 'a'.repeat(64), `https://example.test/?token=${CANARY}`],
    );

    // Sender domains: one verified, one pending, and another org's.
    // The table's guard (ENABLE ALWAYS, no staff bypass) lets a row in only as pending with no check result, and a state change only as the system, so the test inserts it pending and lifts the guard for the
    // one statement that gives it a verified state and a check error text to hide.
    await sqlAdmin(
      `INSERT INTO ludy_email.sender_domain (org_id, domain, status, verify_token, dkim_selector, dkim_public_key)
       VALUES ($1, 'mail.example-a.test', 'pending', $2, $3, $4)`,
      [orgA, VERIFY_TOKEN, DKIM_SELECTOR, DKIM_KEY],
    );
    await sqlAdmin(
      `ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard;
       UPDATE ludy_email.sender_domain SET status = 'verified', txt_ok = true, spf_ok = true, dkim_ok = true, dmarc_present = true, check_error = 'dns_unavailable', verified_at = now(), checked_at = now()
        WHERE org_id = '${orgA}' AND domain = 'mail.example-a.test';
       ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;`,
    );
    await sqlAdmin(
      `INSERT INTO ludy_email.sender_domain (org_id, domain, status, verify_token, dkim_selector, dkim_public_key) VALUES ($1, 'pending.example-a.test', 'pending', $2, $3, $4)`,
      [orgA, PENDING_TOKEN, DKIM_SELECTOR, DKIM_KEY],
    );
    await sqlAdmin(
      `INSERT INTO ludy_email.sender_domain (org_id, domain, status, verify_token, dkim_selector, dkim_public_key) VALUES ($1, 'mail.example-b.test', 'pending', $2, 'b-selector', $3)`,
      [orgB, B_TOKEN, DKIM_KEY],
    );

    // Email drip sequences (#10369): one active approved sequence with 2 steps & 1 active enrollment in org A,
    // one draft sequence in org A, and one sequence in org B. Step bodies carry CANARY to prove zero body leakage.
    const seqA = await exec<{ id: string }>(orgA, 'owner', 'email.sequence.create', {
      name: `Chuỗi A${ZWSP} chào mừng`,
      topicId: a.topic,
      triggerKind: 'topic_subscribed',
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: `Bước 1 ${CANARY}`, blocks: [{ type: 'text', text: `Nội dung bước 1 ${CANARY}` }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: `Bước 2 ${CANARY}`, blocks: [{ type: 'text', text: `Nội dung bước 2 ${CANARY}` }] },
      ],
    });
    const seqASubmitted = await exec<{ currentContentHash: string }>(orgA, 'owner', 'email.sequence.submit', { id: seqA.id });
    await exec(orgA, 'owner', 'email.sequence.decide', { id: seqA.id, decision: 'approve', expectedContentHash: seqASubmitted.currentContentHash });
    await sqlAdmin(
      `INSERT INTO ludy_email.sequence_enrollment (org_id, sequence_id, contact_point_id, status, current_step, next_send_at)
       VALUES ($1, $2, $3, 'active', 0, now() + interval '1 hour')`,
      [orgA, seqA.id, a.contacts[0]],
    );

    const seqADraft = await exec<{ id: string }>(orgA, 'owner', 'email.sequence.create', {
      name: 'Chuỗi nháp A',
      topicId: a.topic,
      triggerKind: 'topic_subscribed',
      steps: [{ stepOrder: 1, delayHours: 1, locale: 'vi', subject: 'Nháp', blocks: [{ type: 'text', text: `Thân nháp ${CANARY}` }] }],
    });

    const seqB = await exec<{ id: string }>(orgB, 'foreign', 'email.sequence.create', {
      name: 'Chuỗi ORG-B-CANARY',
      topicId: b.topic,
      triggerKind: 'topic_subscribed',
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'B1', blocks: [{ type: 'text', text: 'Nội dung B' }] }],
    });
    Object.assign(ids, { seqA: seqA.id, seqADraft: seqADraft.id, seqB: seqB.id });

    // External Email API v1 mail rows vs internal HR/eSign/Finance/DOI/Org B rows (#10369).
    const apiMsgQueued = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'email.api_v1', 'email.api_v1', $2, $3, $4, $5::jsonb, $6, 'queued') RETURNING id`,
      [orgA, `api-queued-${CANARY.toLowerCase()}@example.test`, '1'.repeat(64), `API Subject ${CANARY}`, JSON.stringify({ secret: CANARY }), `<api-q-${randomUUID()}@test>`],
    );
    const apiMsgSent = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'email.api_v1', 'email.api_v1', $2, $3, $4, $5::jsonb, $6, 'queued') RETURNING id`,
      [orgA, `api-sent-${CANARY.toLowerCase()}@example.test`, '2'.repeat(64), `API Sent ${CANARY}`, JSON.stringify({ secret: CANARY }), `<api-s-${randomUUID()}@test>`],
    );
    await sqlAdmin(`UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2`, [orgA, apiMsgSent.rows[0]!.id]);
    await sqlAdmin(`UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider_message_id = $3 WHERE org_id = $1 AND id = $2`, [orgA, apiMsgSent.rows[0]!.id, 'prov-' + randomUUID()]);

    // Non-API rows in org A (must NEVER appear in ludy_email_api_messages) + API row in org B.
    const hrMail = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'hr.payslip.send', 'hr.payslip', 'employee@example.test', $2, 'Payslip secret', '{}'::jsonb, $3, 'queued') RETURNING id`,
      [orgA, '3'.repeat(64), `<hr-${randomUUID()}@test>`],
    );
    const signMail = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'sign.otp', 'sign.otp', 'signer@example.test', $2, 'OTP 123456', '{}'::jsonb, $3, 'queued') RETURNING id`,
      [orgA, '4'.repeat(64), `<sign-${randomUUID()}@test>`],
    );
    const finMail = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'finance.invoice.send', 'finance.invoice', 'billing@example.test', $2, 'Invoice #99', '{}'::jsonb, $3, 'queued') RETURNING id`,
      [orgA, '5'.repeat(64), `<fin-${randomUUID()}@test>`],
    );
    const orgBApiMail = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'email.api_v1', 'email.api_v1', 'orgb@example.test', $2, 'Org B API', '{}'::jsonb, $3, 'queued') RETURNING id`,
      [orgB, '6'.repeat(64), `<orgb-${randomUUID()}@test>`],
    );
    Object.assign(ids, {
      apiMsgQueued: apiMsgQueued.rows[0]!.id,
      apiMsgSent: apiMsgSent.rows[0]!.id,
      hrMail: hrMail.rows[0]!.id,
      signMail: signMail.rows[0]!.id,
      finMail: finMail.rows[0]!.id,
      orgBApiMail: orgBApiMail.rows[0]!.id,
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const sorted = (o: object) => Object.keys(o).sort();
  const everything = async (): Promise<string> =>
    JSON.stringify([
      await read('email.mcp.senders'),
      await read('email.mcp.templates'),
      await read('email.mcp.topics'),
      await read('email.mcp.audiences'),
      await read('email.mcp.campaigns'),
      await read('email.mcp.campaign_results', { campaignId: ids.campaignA }),
      await read('email.mcp.sequences'),
      await read('email.mcp.api_messages'),
    ]);

  it('answers the senders with exactly the allowlisted keys, and never the token, selector, key or an error text', async () => {
    const out = await read<{ senders: Row[]; truncated: boolean }>('email.mcp.senders');
    expect(sorted(out)).toEqual(['senders', 'truncated']);
    expect(out.senders.map((s) => s.domain)).toEqual(['mail.example-a.test', 'pending.example-a.test']);
    for (const s of out.senders) expect(sorted(s)).toEqual(SENDER_KEYS);
    expect(out.senders[0]).toMatchObject({ status: 'verified', txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, heldElsewhere: false });
    expect(out.senders[1]).toMatchObject({ status: 'pending', txtOk: null, verifiedAt: null });
    const text = JSON.stringify(out);
    for (const secret of [VERIFY_TOKEN, PENDING_TOKEN, B_TOKEN, DKIM_SELECTOR, DKIM_KEY, 'dns_unavailable', 'mail.example-b.test']) expect(text).not.toContain(secret);
  });

  it('answers the templates, topics and audiences with exactly their keys, plain lines, counts and no canary', async () => {
    const templates = await read<{ templates: Row[] }>('email.mcp.templates');
    const mine = templates.templates.filter((t) => t.id === ids.templateA);
    expect(mine).toHaveLength(1);
    for (const t of templates.templates) expect(sorted(t)).toEqual(TEMPLATE_KEYS);
    expect(mine[0]).toMatchObject({ kind: 'campaign', name: 'Mẫu A', published: false });

    const topics = await read<{ topics: Row[] }>('email.mcp.topics');
    expect(topics.topics).toHaveLength(1);
    expect(sorted(topics.topics[0]!)).toEqual(TOPIC_KEYS);
    expect(topics.topics[0]).toMatchObject({ id: ids.topicA, name: 'Chủ đề A', isDefault: true, welcomeTemplateId: null });

    const audiences = await read<{ audiences: Array<Row & { filter: Row }> }>('email.mcp.audiences');
    expect(audiences.audiences).toHaveLength(2);
    for (const a of audiences.audiences) expect(sorted(a)).toEqual(AUDIENCE_KEYS);
    const list = audiences.audiences.find((a) => a.id === ids.listA)!;
    const segment = audiences.audiences.find((a) => a.id === ids.segmentA)!;
    expect(list).toMatchObject({ kind: 'list', name: 'Tệp A', memberCount: 6, filter: {} });
    expect(segment.kind).toBe('segment');
    // The structured filter leaves, the typed search never does.
    expect(segment.filter).toEqual({ partyKind: 'person', topicId: ids.topicA });
  });

  it('answers the campaigns with exactly their keys, the approval state from the status, and the guard beside the list', async () => {
    const out = await read<{ campaigns: Array<Row & { topic: Row; audience: Row }>; total: number; truncated: boolean; clickTrackingEnabled: boolean; guard: Row }>('email.mcp.campaigns');
    expect(sorted(out)).toEqual(CAMPAIGNS_TOP_KEYS);
    expect(out.total).toBe(2);
    expect(out.truncated).toBe(false);
    expect(out.clickTrackingEnabled).toBe(false);
    expect(out.guard).toEqual({ paused: false, pausedAt: null, reason: null });
    for (const c of out.campaigns) expect(sorted(c)).toEqual(CAMPAIGN_KEYS);
    const first = out.campaigns.find((c) => c.id === ids.campaignA)!;
    expect(first).toMatchObject({ name: 'Chiến dịch A mùa hè', status: 'draft', approvalState: 'not_submitted', aiDrafted: false, revision: 1, topic: { id: ids.topicA, name: 'Chủ đề A' }, audience: { id: ids.listA, name: 'Tệp A' } });
    expect(out.campaigns.find((c) => c.id === ids.campaignA2)).toMatchObject({ status: 'approved', approvalState: 'approved' });

    const drafts = await read<{ campaigns: Row[]; total: number }>('email.mcp.campaigns', { status: 'draft' });
    expect(drafts.campaigns.map((c) => c.id)).toEqual([ids.campaignA]);
    expect(drafts.total).toBe(1);
    expect((await read<{ campaigns: Row[] }>('email.mcp.campaigns', { limit: 1 })).campaigns).toHaveLength(1);

    // The guard's pause shows once the org's marketing guard stopped sending.
    await sqlAdmin("INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason) VALUES ($1, now(), 'complaint_rate') ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = now(), guard_pause_reason = 'complaint_rate'", [orgA]);
    const paused = await read<{ guard: { paused: boolean; reason: string | null } }>('email.mcp.campaigns');
    expect(paused.guard.paused).toBe(true);
    expect(paused.guard.reason).toBe('complaint_rate');
    await sqlAdmin('UPDATE ludy_email.marketing_setting SET guard_paused_at = NULL, guard_pause_reason = NULL WHERE org_id = $1', [orgA]);
  });

  it('answers the results of a campaign as counts, and clicks only when the org turned click tracking on', async () => {
    const off = await read<Row & { recipients: Row; skippedByReason: Row }>('email.mcp.campaign_results', { campaignId: ids.campaignA });
    expect(sorted(off)).toEqual(RESULTS_KEYS);
    expect(sorted(off.recipients)).toEqual(RECIPIENT_KEYS);
    expect(off.recipients).toEqual({ total: 6, sent: 4, delivered: 2, bounced: 1, complained: 1, skipped: 1, failed: 1, ambiguous: 0 });
    expect(off.skippedByReason).toEqual({ freq_cap_24h: 1 });
    expect(off).toMatchObject({ campaignId: ids.campaignA, unsubscribed: 0, clickTrackingEnabled: false, totalClicks: null });
    // A real opt-out: the mail the contact was sent, and the opt-out their click on its unsubscribe link recorded with that mail's id. The count is read through the sealed company context from the
    // consent events and the recipient rows, never from the mail tables, so it must come out as 1 (and nothing of the mail or the contact leaves).
    const mail = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, template_key, to_address, to_hash, message_id_header, status)
       VALUES ($1, 'transactional', 'email.campaign.test', 'email.campaign', $2, $3, $4, 'queued') RETURNING id`,
      [orgA, 'optout-' + randomUUID() + '@example.test', 'b'.repeat(64), `<optout-${randomUUID()}@test>`],
    );
    const mailId = mail.rows[0]!.id;
    // The guard lets a mail be inserted only as queued (or sending, suppressed), then walk queued -> sending -> sent.
    await sqlAdmin(`UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2`, [orgA, mailId]);
    await sqlAdmin(`UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider_message_id = $3 WHERE org_id = $1 AND id = $2`, [orgA, mailId, 'p-' + randomUUID()]);
    await sqlAdmin('UPDATE ludy_email.campaign_recipient SET mail_message_id = $1 WHERE org_id = $2 AND campaign_id = $3 AND contact_point_id = $4', [mailId, orgA, ids.campaignA, ids.contactA0]);
    await sqlAdmin(
      `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence) VALUES ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:one_click', $4::jsonb)`,
      [orgA, ids.contactA0, ids.topicA, JSON.stringify({ mailId })],
    );
    const unsub = await read<Row & { recipients: Row }>('email.mcp.campaign_results', { campaignId: ids.campaignA });
    expect(unsub).toMatchObject({ unsubscribed: 1 });
    expect(sorted(unsub)).toEqual(RESULTS_KEYS);
    expect(JSON.stringify(unsub)).not.toContain(mailId);
    expect(JSON.stringify(unsub)).not.toContain('optout-');
    await sqlAdmin('INSERT INTO ludy_email.marketing_setting (org_id, click_tracking_enabled) VALUES ($1, true) ON CONFLICT (org_id) DO UPDATE SET click_tracking_enabled = true', [orgA]);
    const on = await read<Row>('email.mcp.campaign_results', { campaignId: ids.campaignA });
    expect(on).toMatchObject({ clickTrackingEnabled: true, totalClicks: 7 });
    expect(JSON.stringify(on)).not.toContain('example.test');
    // A campaign nobody was mailed shows zeros, not an error.
    expect((await read<{ recipients: Row }>('email.mcp.campaign_results', { campaignId: ids.campaignA2 })).recipients).toMatchObject({ total: 0, sent: 0 });
    await sqlAdmin('UPDATE ludy_email.marketing_setting SET click_tracking_enabled = false WHERE org_id = $1', [orgA]);
  });

  it('answers email.mcp.sequences and email.mcp.api_messages with exact allowlisted keys, zero PII, and strict email.api_v1 isolation (#10369)', async () => {
    const seqOut = await read<{ sequences: Row[]; total: number; truncated: boolean }>('email.mcp.sequences');
    expect(sorted(seqOut)).toEqual(['sequences', 'total', 'truncated']);
    expect(seqOut.total).toBe(2);
    expect(seqOut.truncated).toBe(false);
    for (const s of seqOut.sequences) expect(sorted(s)).toEqual(SEQUENCE_KEYS);
    const activeSeq = seqOut.sequences.find((s) => s.id === ids.seqA)!;
    expect(activeSeq).toMatchObject({
      id: ids.seqA,
      name: 'Chuỗi A chào mừng',
      status: 'active',
      triggerKind: 'topic_subscribed',
      topicId: ids.topicA,
      stepCount: 2,
      activeEnrollmentCount: 1,
    });
    const activeOnly = await read<{ sequences: Row[]; total: number }>('email.mcp.sequences', { status: 'active' });
    expect(activeOnly.total).toBe(1);
    expect(activeOnly.sequences.map((s) => s.id)).toEqual([ids.seqA]);
    expect(JSON.stringify(seqOut)).not.toContain(ids.seqB!);

    const apiOut = await read<{ counts: Row; messages: Row[] }>('email.mcp.api_messages');
    expect(sorted(apiOut)).toEqual(['counts', 'messages']);
    expect(sorted(apiOut.counts)).toEqual(API_MSG_COUNTS_KEYS);
    expect(apiOut.counts).toEqual({
      total: 2,
      queued: 1,
      sending: 0,
      sent: 1,
      delivered: 0,
      bounced: 0,
      complained: 0,
      failed: 0,
      suppressed: 0,
      ambiguous: 0,
    });
    expect(apiOut.messages).toHaveLength(2);
    for (const m of apiOut.messages) expect(sorted(m)).toEqual(API_MSG_ITEM_KEYS);
    const returnedIds = new Set(apiOut.messages.map((m) => m.id));
    expect(returnedIds.has(ids.apiMsgQueued)).toBe(true);
    expect(returnedIds.has(ids.apiMsgSent)).toBe(true);
    // Must strictly exclude HR payslips, eSign OTPs, Finance invoices, and Org B API rows.
    for (const excluded of [ids.hrMail!, ids.signMail!, ids.finMail!, ids.orgBApiMail!]) {
      expect(returnedIds.has(excluded)).toBe(false);
    }
    const apiText = JSON.stringify(apiOut);
    for (const forbidden of [CANARY, '@example.test', 'Payslip', 'OTP 123456', 'Invoice #99', 'hr.payslip', 'sign.otp', 'finance.invoice']) {
      expect(apiText).not.toContain(forbidden);
    }

    const sentOnly = await read<{ counts: Row; messages: Row[] }>('email.mcp.api_messages', { status: 'sent' });
    expect(sentOnly.counts).toEqual({
      total: 2,
      queued: 1,
      sending: 0,
      sent: 1,
      delivered: 0,
      bounced: 0,
      complained: 0,
      failed: 0,
      suppressed: 0,
      ambiguous: 0,
    });
    expect(sentOnly.messages.map((m) => m.id)).toEqual([ids.apiMsgSent]);

    // Org B sees only its own 1 email.api_v1 row and 1 sequence.
    const orgBMsgs = await read<{ counts: Row; messages: Row[] }>('email.mcp.api_messages', {}, 'foreign', orgB);
    expect(orgBMsgs.counts).toMatchObject({ total: 1, queued: 1 });
    expect(orgBMsgs.messages.map((m) => m.id)).toEqual([ids.orgBApiMail]);

    const orgBSeqs = await read<{ sequences: Row[]; total: number }>('email.mcp.sequences', {}, 'foreign', orgB);
    expect(orgBSeqs.total).toBe(1);
    expect(orgBSeqs.sequences.map((s) => s.id)).toEqual([ids.seqB]);

    // Direct definer call without a valid sealed MCP company context returns empty.
    const unsealed = await sqlAdmin<{ res: { counts: { total: number }; messages: unknown[] } }>(
      'SELECT ludy_email.mcp_api_v1_messages(20, NULL) AS res',
    );
    expect(unsealed.rows[0]!.res).toEqual({
      counts: { total: 0, queued: 0, sending: 0, sent: 0, delivered: 0, bounced: 0, complained: 0, failed: 0, suppressed: 0, ambiguous: 0 },
      messages: [],
    });

    // Hardened definer metadata: SECURITY DEFINER with search_path = pg_catalog, pg_temp.
    const procMeta = await sqlAdmin<{ prosecdef: boolean; proconfig: string[] | null }>(
      `SELECT p.prosecdef, p.proconfig
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_email' AND p.proname = 'mcp_api_v1_messages'`,
    );
    expect(procMeta.rows).toHaveLength(1);
    expect(procMeta.rows[0]!.prosecdef).toBe(true);
    expect(procMeta.rows[0]!.proconfig).toContain('search_path=pg_catalog, pg_temp');

    // Revoked company grant fails closed inside ludy_email.mcp_api_v1_messages even if replayed.
    const revokedGrantId = await insertGrant(orgA, users.owner!, 'company');
    await sqlAdmin('UPDATE ludy_kernel.agent_grant SET revoked_at = clock_timestamp() WHERE org_id = $1 AND id = $2', [orgA, revokedGrantId]);
    const revokedRes = await runtime.query<{ counts: { total: number }; messages: unknown[] }>(
      'email.mcp.api_messages',
      {},
      { actor: mcpActor(users.owner!, revokedGrantId, 'company'), orgId: orgA },
    ).catch((err) => err);
    if (revokedRes instanceof DomainError) {
      expect(['FORBIDDEN', 'UNAUTHENTICATED', 'MCP_GRANT_INVALID', 'MCP_GRANT_REVOKED']).toContain(revokedRes.code);
    } else {
      expect(revokedRes).toEqual({
        counts: { total: 0, queued: 0, sending: 0, sent: 0, delivered: 0, bounced: 0, complained: 0, failed: 0, suppressed: 0, ambiguous: 0 },
        messages: [],
      });
    }
  });

  it('never lets a canary or a person leave: no address, block, reply-to, preference text, typed search, link target or other org', async () => {
    const text = await everything();
    expect(text).not.toContain(CANARY);
    expect(text.toLowerCase()).not.toContain(CANARY.toLowerCase());
    for (const email of contactEmails) expect(text).not.toContain(email);
    expect(text).not.toContain('@example.test');
    expect(text).not.toContain('ORG-B-CANARY');
    expect(text).not.toContain('Cong ty Email MCP B');
    expect(text).not.toContain(ids.campaignB!);
  });

  it('answers every text as one plain line', async () => {
    const out = JSON.parse(await everything()) as unknown[];
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(out);
    expect(strings.length).toBeGreaterThan(20);
    for (const s of strings) expect(HIDDEN.test(s), s).toBe(false);
  });

  it('keeps the other org out: its campaign is not found, and its rows never appear in a list', async () => {
    expect((await refusal(read('email.mcp.campaign_results', { campaignId: ids.campaignB }))).code).toBe('CAMPAIGN_NOT_FOUND');
    expect((await refusal(read('email.mcp.campaign_results', { campaignId: randomUUID() }))).code).toBe('CAMPAIGN_NOT_FOUND');
    const own = await read<{ campaigns: Array<{ id: string }> }>('email.mcp.campaigns', {}, 'foreign', orgB);
    expect(own.campaigns.map((c) => c.id)).toEqual([ids.campaignB]);
    expect((await read<{ senders: Row[] }>('email.mcp.senders', {}, 'foreign', orgB)).senders.map((s) => s.domain)).toEqual(['mail.example-b.test']);
  });

  it('refuses a member-bound grant, a browser session, a grant without the read scope, input outside the schema, and answers MODULE_OFF with the Email app off', async () => {
    const memberGrant = await insertGrant(orgA, users.member!, 'member');
    const asMember = { actor: mcpActor(users.member!, memberGrant, 'member'), orgId: orgA };
    const ownerGrant = await insertGrant(orgA, users.owner!, 'company');
    const asOwner = { actor: mcpActor(users.owner!, ownerGrant, 'company'), orgId: orgA };
    const queries: Array<[string, unknown]> = [
      ['email.mcp.senders', {}],
      ['email.mcp.templates', {}],
      ['email.mcp.topics', {}],
      ['email.mcp.audiences', {}],
      ['email.mcp.campaigns', {}],
      ['email.mcp.campaign_results', { campaignId: ids.campaignA }],
      ['email.mcp.sequences', {}],
      ['email.mcp.api_messages', {}],
    ];
    for (const [name, input] of queries) {
      expect((await refusal(runtime.query(name, input, asMember))).code, `member grant ${name}`).toBe('FORBIDDEN');
      expect((await refusal(runtime.query(name, input, { actor: asUser('owner'), orgId: orgA }))).code, `browser ${name}`).toBe('FORBIDDEN');
      expect((await refusal(runtime.query(name, input, { actor: mcpActor(users.owner!, ownerGrant, 'company', []), orgId: orgA }))).code, `no scope ${name}`).toBe('FORBIDDEN');
    }
    // Input outside the schema is refused, not passed to the query.
    for (const [name, input] of [
      ['email.mcp.senders', { smuggled: 1 }],
      ['email.mcp.campaigns', { limit: 51 }],
      ['email.mcp.campaigns', { status: 'bogus' }],
      ['email.mcp.campaign_results', { campaignId: 'x' }],
      ['email.mcp.sequences', { limit: 51 }],
      ['email.mcp.sequences', { status: 'bogus' }],
      ['email.mcp.api_messages', { limit: 51 }],
      ['email.mcp.api_messages', { status: 'bogus' }],
    ] as const) {
      await refusal(runtime.query(name, input, asOwner));
    }
    await runtime.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asMfa('owner'), orgId: orgA });
    try {
      expect((await refusal(runtime.query('email.mcp.campaigns', {}, asOwner))).code).toBe('MODULE_OFF');
      expect((await refusal(runtime.query('email.mcp.sequences', {}, asOwner))).code).toBe('MODULE_OFF');
      expect((await refusal(runtime.query('email.mcp.api_messages', {}, asOwner))).code).toBe('MODULE_OFF');
    } finally {
      await runtime.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asMfa('owner'), orgId: orgA });
    }
    expect((await runtime.query<{ total: number }>('email.mcp.campaigns', {}, asOwner)).total).toBe(2);
  });
});
