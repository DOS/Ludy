// SPDX-License-Identifier: AGPL-3.0-only
// Database and projection privacy invariants for Email preset behaviour segments (#6824, epic #3857, ADR-0051):
//   - `crm.segment.behaviour_parties`: internal CRM read port returning deduplicated org-scoped party IDs only,
//     access ['owner', 'admin'], refuses member-bound MCP grants, NEVER exposed as a public MCP tool.
//   - `email.mcp.segment_presets` (`ludy_email_segment_presets`): counts only for bought, quoted, and booked over the
//     last N days; masks presets below EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE (eligible: false, belowMinimum: true, count: null);
//     never leaks member lists, party IDs, names, emails, phones, or cross-org data.
//   - `email.mcp.campaign_draft_save`: accepts behaviourPreset by name, deterministically refuses presets or behaviour
//     segments below EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE, and succeeds when eligible.
//   - Audience write commands continue refusing MCP. Unsubscribe and suppression rules apply identically.
// Self-contained invariant suite file: imports only workspace packages, app code under test, and `./fixtures/*`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries, resolveSubscribedAudienceCandidates } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY = 'CANARY-BEHAVIOUR-6824';
const TOP_KEYS = ['minimumSize', 'presets', 'withinDays'];
const PRESET_KEYS = ['belowMinimum', 'count', 'eligible', 'preset'];

type Row = Record<string, unknown>;

suite('Email preset behaviour segments and internal CRM read port (#6824)', () => {
  const dbName = `ludy_test_email_presets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime!: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const boughtPartyIdsA: string[] = [];
  const quotedPartyIdsA: string[] = [];
  const bookedPartyIdsA: string[] = [];
  const boughtContactIdsA: string[] = [];

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  async function insertGrant(
    org: string,
    userId: string,
    kind: 'company' | 'member' = 'company',
    scopes: readonly string[] = ['ludy.read'],
  ): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP Client', 'mcp.example.com', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, ${kind === 'member' ? '$3' : 'NULL'})`,
      [org, id, userId, `client-${id}`, scopes, `oauth-${id}`, kind],
    );
    return id;
  }

  const mcpActor = (
    userId: string,
    grantId: string,
    kind: 'company' | 'member' = 'company',
    scopes: readonly string[] = ['ludy.read'],
  ): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: 'client-1', clientName: 'Test MCP Client', scopes, kind },
  });

  const asCompanyGrant = async (who: string, scopes: readonly string[] = ['ludy.read'], org = orgA) => ({
    actor: mcpActor(users[who]!, await insertGrant(org, users[who]!, 'company', scopes), 'company', scopes),
    orgId: org,
  });

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('expected a refusal');
  }

  const exec = async <T = Row>(org: string, who: string, command: string, input: unknown): Promise<T> =>
    runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'presets-app-pw', ludy_worker: 'presets-worker-pw' }, dbIds);
    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'presets-app-pw'), max: 5 }, dbIds);
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    });
    for (const key of ['owner', 'admin', 'member', 'foreign']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'mcp-presets-inv',
        subject: key,
        email: `${key}@presets.test`,
        name: `User ${key}`,
      });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong ty Presets A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Cong ty Presets B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgA, users.admin, users.member],
    );
    await sqlAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgA]);

    const topicA = await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', {
      name: 'Tin khuyen mai A',
      preferenceText: 'Dong y nhan tin A',
      isDefault: true,
    });
    const topicB = await exec<{ id: string }>(orgB, 'foreign', 'email.topic.create', {
      name: 'Tin khuyen mai B',
      preferenceText: 'Dong y nhan tin B',
      isDefault: true,
    });
    ids.topicA = topicA.id;
    ids.topicB = topicB.id;

    // Seed pipeline stages in orgA and orgB.
    const wonStageA = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thang', 'won', 1) RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    const openStageA = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Moi', 'open', 2) RETURNING id`,
        [orgA],
      )
    ).rows[0]!.id;
    const wonStageB = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Thang B', 'won', 1) RETURNING id`,
        [orgB],
      )
    ).rows[0]!.id;

    // Seed 12 bought contacts in orgA (above EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE = 10),
    // 11 subscribed to topicA and 1 unsubscribed (so topicA count = 11, all-contacts count = 12).
    for (let i = 0; i < 12; i += 1) {
      const email = `bought-${i}-${CANARY.toLowerCase()}@example.test`;
      const contact = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
        email,
        name: `Bought ${CANARY} ${i}`,
        topicIds: [topicA.id],
        consentBasis: 'in_person',
      });
      boughtPartyIdsA.push(contact.partyId);
      boughtContactIdsA.push(contact.id);
      await sqlAdmin(
        `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
         VALUES ($1, $2, $3, $4, $5, now() - interval '5 days', $6)`,
        [orgA, contact.partyId, `Won deal ${i}`, wonStageA, `a${i}`, users.owner],
      );
    }
    // Unsubscribe the 12th bought contact from topicA.
    await exec(orgA, 'owner', 'email.subscription.change', {
      contactPointId: boughtContactIdsA[11]!,
      topicId: topicA.id,
      action: 'opt_out',
      basis: 'in_person',
    });

    // Seed 3 quoted contacts in orgA (below EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE = 10).
    for (let i = 0; i < 3; i += 1) {
      const contact = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
        email: `quoted-${i}-${CANARY.toLowerCase()}@example.test`,
        name: `Quoted ${CANARY} ${i}`,
        topicIds: [topicA.id],
        consentBasis: 'in_person',
      });
      quotedPartyIdsA.push(contact.partyId);
      const dealId = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [orgA, contact.partyId, `Open deal ${i}`, openStageA, `q${i}`, users.owner],
        )
      ).rows[0]!.id;
      await sqlAdmin(
        `INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, status, valid_until, sent_at, created_by)
         VALUES ($1, $2, $3, 'sent', (now() + interval '14 days')::date, now() - interval '3 days', $4)`,
        [orgA, dealId, contact.partyId, users.owner],
      );
    }

    // Seed 2 booked contacts in orgA (1 confirmed with calendar_event_id + 1 pending, both below minimum)
    // plus 1 old confirmed booking (120 days ago, excluded at 90 days).
    const eventTypeA = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1, 'tu-van', 'Tu van', 30, $2, $2) RETURNING id`,
        [orgA, users.owner],
      )
    ).rows[0]!.id;
    for (let i = 0; i < 2; i += 1) {
      const contact = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
        email: `booked-${i}-${CANARY.toLowerCase()}@example.test`,
        name: `Booked ${CANARY} ${i}`,
        topicIds: [topicA.id],
        consentBasis: 'in_person',
      });
      bookedPartyIdsA.push(contact.partyId);
      if (i === 0) {
        const calEventId = (
          await sqlAdmin<{ id: string }>(
            `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, created_by)
             VALUES ($1, $2, now() + interval '2 days', now() + interval '2 days 30 minutes', 'Asia/Ho_Chi_Minh', 'Lich tu van 0', $2)
             RETURNING id`,
            [orgA, users.owner],
          )
        ).rows[0]!.id;
        await sqlAdmin(
          `INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id, time_zone, created_at)
           VALUES ($1, $2, now() + interval '2 days', now() + interval '2 days 30 minutes', 'confirmed', $3, $4, 'Asia/Ho_Chi_Minh', now() - interval '2 days')`,
          [orgA, eventTypeA, calEventId, contact.partyId],
        );
      } else {
        await sqlAdmin(
          `INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, party_id, time_zone, created_at)
           VALUES ($1, $2, now() + interval '3 days', now() + interval '3 days 30 minutes', 'pending', $3, 'Asia/Ho_Chi_Minh', now() - interval '2 days')`,
          [orgA, eventTypeA, contact.partyId],
        );
      }
    }
    const oldBooked = await exec<{ id: string; partyId: string }>(orgA, 'owner', 'email.contact.create', {
      email: `booked-old-${CANARY.toLowerCase()}@example.test`,
      name: `Old Booked ${CANARY}`,
      topicIds: [topicA.id],
      consentBasis: 'in_person',
    });
    const oldCalEventId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, created_by)
         VALUES ($1, $2, now() - interval '120 days', now() - interval '119 days', 'Asia/Ho_Chi_Minh', 'Lich cu', $2)
         RETURNING id`,
        [orgA, users.owner],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id, time_zone, created_at)
       VALUES ($1, $2, now() - interval '120 days', now() - interval '119 days', 'confirmed', $3, $4, 'Asia/Ho_Chi_Minh', now() - interval '120 days')`,
      [orgA, eventTypeA, oldCalEventId, oldBooked.partyId],
    );

    // Seed 12 bought contacts in orgB to prove cross-org isolation.
    for (let i = 0; i < 12; i += 1) {
      const contact = await exec<{ id: string; partyId: string }>(orgB, 'foreign', 'email.contact.create', {
        email: `orgb-bought-${i}@example.test`,
        name: `OrgB Bought ${i}`,
        topicIds: [topicB.id],
        consentBasis: 'in_person',
      });
      await sqlAdmin(
        `INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, closed_at, created_by)
         VALUES ($1, $2, $3, $4, $5, now() - interval '2 days', $6)`,
        [orgB, contact.partyId, `OrgB deal ${i}`, wonStageB, `b${i}`, users.foreign],
      );
    }

    // Create two saved behaviour segments in orgA (by human owner): bought (eligible, >= 10) and quoted (below minimum, 3).
    const boughtSeg = await exec<{ id: string }>(orgA, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Khach da mua 90 ngay',
      filter: { behaviour: { preset: 'bought', withinDays: 90 } },
    });
    const quotedSeg = await exec<{ id: string }>(orgA, 'owner', 'email.audience.create', {
      kind: 'segment',
      name: 'Khach da bao gia 90 ngay',
      filter: { behaviour: { preset: 'quoted', withinDays: 90 } },
    });
    ids.boughtSeg = boughtSeg.id;
    ids.quotedSeg = quotedSeg.id;
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('never exposes crm.segment.behaviour_parties as an MCP tool, and offers ludy_email_segment_presets to company grants only', () => {
    const company: UserActor = {
      type: 'user',
      userId: 'u1',
      aal: 'aal1',
      mcp: { grantId: 'g1', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const member: UserActor = {
      type: 'user',
      userId: 'u2',
      aal: 'aal1',
      mcp: { grantId: 'g2', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.member.read'], kind: 'member' },
    };
    const companyTools = toolsFor({} as unknown as Runtime, company, 'org', new DraftBudget(), new McpWriteBudget()).map((t) => t.name);
    const memberTools = toolsFor({} as unknown as Runtime, member, 'org', new DraftBudget(), new McpWriteBudget()).map((t) => t.name);
    expect(companyTools).toContain('ludy_email_segment_presets');
    expect(memberTools).not.toContain('ludy_email_segment_presets');
    for (const name of [...companyTools, ...memberTools]) {
      expect(name).not.toMatch(/behaviour_parties/);
    }
  });

  it('returns only deduplicated org-scoped party IDs from crm.segment.behaviour_parties, enforcing owner/admin and company-grant gates', async () => {
    const bought = await runtime.query<{ partyIds: string[] }>(
      'crm.segment.behaviour_parties',
      { preset: 'bought', withinDays: 90 },
      await asCompanyGrant('owner'),
    );
    expect(Object.keys(bought)).toEqual(['partyIds']);
    expect([...bought.partyIds].sort()).toEqual([...boughtPartyIdsA].sort());

    const quoted = await runtime.query<{ partyIds: string[] }>(
      'crm.segment.behaviour_parties',
      { preset: 'quoted', withinDays: 90 },
      await asCompanyGrant('admin'),
    );
    expect([...quoted.partyIds].sort()).toEqual([...quotedPartyIdsA].sort());

    const booked = await runtime.query<{ partyIds: string[] }>(
      'crm.segment.behaviour_parties',
      { preset: 'booked', withinDays: 90 },
      await asCompanyGrant('owner'),
    );
    expect([...booked.partyIds].sort()).toEqual([...bookedPartyIdsA].sort());

    // Member role refused (both plain session and member-bound MCP grant).
    const memberPlain = await refusal(
      runtime.query('crm.segment.behaviour_parties', { preset: 'bought', withinDays: 90 }, { actor: asUser('member'), orgId: orgA }),
    );
    expect(memberPlain.status).toBe(403);
    const memberGrantId = await insertGrant(orgA, users.owner!, 'member', ['ludy.read']);
    const memberMcp = await refusal(
      runtime.query('crm.segment.behaviour_parties', { preset: 'bought', withinDays: 90 }, {
        actor: mcpActor(users.owner!, memberGrantId, 'member', ['ludy.read']),
        orgId: orgA,
      }),
    );
    expect(memberMcp.status).toBe(403);
  });

  it('returns counts only from email.mcp.segment_presets, masks below-minimum presets, respects topic unsubscribe, and leaks zero PII', async () => {
    const allOut = await runtime.query<{ withinDays: number; minimumSize: number; presets: Array<Row> }>(
      'email.mcp.segment_presets',
      { withinDays: 90 },
      await asCompanyGrant('owner'),
    );
    expect(Object.keys(allOut).sort()).toEqual(TOP_KEYS);
    expect(allOut.withinDays).toBe(90);
    expect(allOut.minimumSize).toBe(EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE);
    for (const p of allOut.presets) expect(Object.keys(p).sort()).toEqual(PRESET_KEYS);
    expect(allOut.presets).toEqual([
      { preset: 'bought', eligible: true, belowMinimum: false, count: 12 },
      { preset: 'quoted', eligible: false, belowMinimum: true, count: null },
      { preset: 'booked', eligible: false, belowMinimum: true, count: null },
    ]);

    // Topic-scoped count excludes the unsubscribed 12th bought contact (11 instead of 12).
    const topicOut = await runtime.query<{ presets: Array<Row> }>(
      'email.mcp.segment_presets',
      { withinDays: 90, topicId: ids.topicA },
      await asCompanyGrant('admin'),
    );
    expect(topicOut.presets[0]).toEqual({ preset: 'bought', eligible: true, belowMinimum: false, count: 11 });

    // Zero PII, party IDs, names, or emails in the serialized output.
    const serialized = JSON.stringify([allOut, topicOut]);
    expect(serialized).not.toContain(CANARY);
    expect(serialized).not.toContain('@example.test');
    for (const pid of [...boughtPartyIdsA, ...quotedPartyIdsA, ...bookedPartyIdsA]) {
      expect(serialized).not.toContain(pid);
    }

    // Cross-org topicId is refused.
    const crossTopic = await refusal(
      runtime.query('email.mcp.segment_presets', { withinDays: 90, topicId: ids.topicB }, await asCompanyGrant('owner')),
    );
    expect(crossTopic.status).toBe(404);

    // Member-bound grant and plain browser session refused.
    const memberGrantId = await insertGrant(orgA, users.owner!, 'member', ['ludy.read']);
    expect(
      (
        await refusal(
          runtime.query('email.mcp.segment_presets', { withinDays: 90 }, {
            actor: mcpActor(users.owner!, memberGrantId, 'member', ['ludy.read']),
            orgId: orgA,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await refusal(runtime.query('email.mcp.segment_presets', { withinDays: 90 }, { actor: asUser('owner'), orgId: orgA }))).status,
    ).toBe(403);
  });

  it('refuses below-minimum behaviour presets in email.mcp.campaign_draft_save, allows eligible presets, and keeps audience writes closed to MCP', async () => {
    const writeGrant = await asCompanyGrant('owner', ['ludy.read', 'ludy.engage.write']);
    const draftBase = {
      name: 'Chien dich mau hanh vi',
      topicId: ids.topicA,
      locale: 'vi' as const,
      fromLocalPart: 'news',
      subject: '[QC] Cam on ban da mua hang',
      preheader: 'Uu dai danh rieng cho ban',
      blocks: [{ type: 'text' as const, text: 'Noi dung thu' }],
    };

    // Below-minimum preset ('quoted', 3 contacts < 10) is deterministically refused both by preset name and by audienceId.
    const byPreset = await refusal(
      runtime.execute('email.mcp.campaign_draft_save', { ...draftBase, behaviourPreset: 'quoted', behaviourWithinDays: 90 }, writeGrant),
    );
    expect(byPreset.code).toBe('SEGMENT_BELOW_MINIMUM');
    expect(byPreset.status).toBe(422);

    const byAudienceId = await refusal(
      runtime.execute('email.mcp.campaign_draft_save', { ...draftBase, audienceId: ids.quotedSeg }, writeGrant),
    );
    expect(byAudienceId.code).toBe('SEGMENT_BELOW_MINIMUM');
    expect(byAudienceId.status).toBe(422);

    // Eligible preset ('bought', 11 subscribed contacts >= 10) succeeds and creates an AI draft.
    const created = await runtime.execute<{ id: string; audienceId: string; aiDrafted: boolean; status: string }>(
      'email.mcp.campaign_draft_save',
      { ...draftBase, behaviourPreset: 'bought', behaviourWithinDays: 90 },
      writeGrant,
    );
    expect(created.status).toBe('draft');
    expect(created.aiDrafted).toBe(true);
    expect(created.audienceId).toBe(ids.boughtSeg);

    // Audience write commands continue refusing MCP grants.
    const audienceWriteRefused = await refusal(
      runtime.execute(
        'email.audience.create',
        { kind: 'segment', name: 'MCP attempt', filter: { behaviour: { preset: 'bought', withinDays: 90 } } },
        writeGrant,
      ),
    );
    expect(audienceWriteRefused.status).toBe(403);
  });

  it('masks below-minimum behaviour segment counts in email.mcp.audiences and respects unsubscribe in candidate resolution', async () => {
    const out = await runtime.query<{ audiences: Array<{ id: string; memberCount: number }> }>(
      'email.mcp.audiences',
      {},
      await asCompanyGrant('owner'),
    );
    const boughtAud = out.audiences.find((a) => a.id === ids.boughtSeg);
    const quotedAud = out.audiences.find((a) => a.id === ids.quotedSeg);
    expect(boughtAud?.memberCount).toBe(12);
    expect(quotedAud?.memberCount).toBe(0);

    // Subscribed candidates exclude the unsubscribed 12th contact (11 returned, not 12).
    const detail = await runtime.query<{ eligibleCount: number }>(
      'email.audience.get',
      { id: ids.boughtSeg!, topicId: ids.topicA!, limit: 50 },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(detail.eligibleCount).toBe(11);
    expect(typeof resolveSubscribedAudienceCandidates).toBe('function');
  });
});
