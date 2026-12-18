// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB tests for BYO social listening sources, items, MCP ingest, triage, CRM/task links, and PDPL erasure (#9894).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SOCIAL_LISTENING_BINDING_PROVIDER,
  SOCIAL_LISTENING_MAX_SOURCES_PER_ORG,
  type SocialListeningItem,
  type SocialListeningItemsSummary,
  type SocialListeningSource,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { listeningHookKeyHash } from '../src/social-listening-webhook.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social listening module commands, queries, MCP ingest & PDPL erasure on PostgreSQL (#9894)', () => {
  const dbName = `ludy_test_social_listening_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@social-listening.test`,
      name: null,
    });
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const setup = new pg.Client({ connectionString: base.toString() });
    await setup.connect();
    await setup.query(`CREATE DATABASE "${dbName}"`);
    await setup.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const teardown = new pg.Client({ connectionString: base.toString() });
    await teardown.connect();
    await teardown.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await teardown.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await teardown.end();
  });

  it('supports source CRUD, secret rotation, test_event urgent alert, item triage, CRM party link, task creation, and viewer restrictions', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(api, asUser(owner), `Social Listen ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`, [
        orgId,
        member,
        viewer,
      ]);
    });

    // 1. Create webhook source as owner.
    const sourceId = randomUUID();
    const hookKey = randomBytes(24).toString('base64url');
    const secret = randomBytes(32).toString('hex');
    const sealed = vault.seal(secret, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId });
    const created = await api.execute<{ source: SocialListeningSource }>(
      'social.listening.source.create',
      {
        id: sourceId,
        kind: 'webhook',
        name: 'Google Maps Reviews',
        hookKeyHash: listeningHookKeyHash(hookKey),
        secretHint: `...${secret.slice(-4)}`,
        sealedSecret: { keyId: sealed.keyId, envelopeBase64: sealed.envelope.toString('base64') },
        keywords: ['ludy'],
        negativeKeywords: ['lua dao'],
        spikeThreshold: 3,
      },
      { actor: asUser(owner), orgId },
    );
    expect(created.source.id).toBe(sourceId);
    expect(created.source.kind).toBe('webhook');

    // Member and viewer cannot create sources (owner/admin only).
    await expect(
      api.execute('social.listening.source.create', { kind: 'mcp', name: 'Forbidden' }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    // 2. Rotate webhook secret.
    const nextHookKey = randomBytes(24).toString('base64url');
    const nextSecret = randomBytes(32).toString('hex');
    const nextSealed = vault.seal(nextSecret, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId });
    const rotated = await api.execute<{ source: SocialListeningSource }>(
      'social.listening.source.rotate_secret',
      {
        id: sourceId,
        hookKeyHash: listeningHookKeyHash(nextHookKey),
        secretHint: `...${nextSecret.slice(-4)}`,
        sealedSecret: { keyId: nextSealed.keyId, envelopeBase64: nextSealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );
    expect(rotated.source.secretHint).toBe(`...${nextSecret.slice(-4)}`);

    // 3. Emit a test event -> creates a tainted item and notifies owners/admins on urgent complaint.
    const testRes = await api.execute<{
      itemId: string;
      sentiment: SocialListeningItem['sentiment'];
      matchedKeywords: string[];
      urgent: boolean;
      spiked: boolean;
    }>('social.listening.source.test_event', { id: sourceId }, { actor: asUser(owner), orgId });
    expect(testRes.itemId).toBeTruthy();
    expect(testRes.urgent).toBe(true);

    const loadedTest = await api.query<{ item: SocialListeningItem }>(
      'social.listening.item.get',
      { id: testRes.itemId },
      { actor: asUser(owner), orgId },
    );
    expect(loadedTest.item.tainted).toBe(true);
    expect(loadedTest.item.status).toBe('open');

    const outboxAlerts = await admin(
      async (c) =>
        (
          await c.query<{ type: string }>(
            `SELECT type FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'social.listening.urgent_alert'`,
            [orgId],
          )
        ).rows,
    );
    expect(outboxAlerts.length).toBeGreaterThanOrEqual(1);

    // 4. List & summary queries.
    const list = await api.query<{ items: SocialListeningItem[]; nextCursor: string | null }>(
      'social.listening.item.list',
      { status: 'open', limit: 20 },
      { actor: asUser(viewer), orgId },
    );
    expect(list.items.some((i) => i.id === testRes.itemId)).toBe(true);

    const summary = await api.query<SocialListeningItemsSummary>(
      'social.listening.item.summary',
      {},
      { actor: asUser(viewer), orgId },
    );
    expect(summary.openCount).toBeGreaterThanOrEqual(1);
    expect(summary.urgentCount).toBeGreaterThanOrEqual(1);

    // 5. Viewer cannot triage; member can triage (and status-preserving note edits keep decided_by intact).
    await expect(
      api.execute('social.listening.item.triage', { id: testRes.itemId, status: 'acknowledged' }, { actor: asUser(viewer), orgId }),
    ).rejects.toThrow();

    const triaged = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.triage',
      { id: testRes.itemId, status: 'acknowledged', sentiment: 'negative', triageNote: 'Da lien he khach' },
      { actor: asUser(member), orgId },
    );
    expect(triaged.item.status).toBe('acknowledged');
    expect(triaged.item.triageSource).toBe('human');
    expect(triaged.item.decidedBy).toBe(member);

    const noteUpdated = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.triage',
      { id: testRes.itemId, triageNote: 'Da lien he lan 2' },
      { actor: asUser(owner), orgId },
    );
    expect(noteUpdated.item.status).toBe('acknowledged');
    expect(noteUpdated.item.decidedBy).toBe(member);
    expect(noteUpdated.item.triageNote).toBe('Da lien he lan 2');

    // 6. Link CRM party and create follow-up task.
    const party = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Van Khach', email: 'khach.listen@example.com', phone: '0901234567' },
      { actor: asUser(owner), orgId },
    );
    const linked = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.link_party',
      { id: testRes.itemId, partyId: party.partyId },
      { actor: asUser(member), orgId },
    );
    expect(linked.item.partyId).toBe(party.partyId);

    const followup = await api.execute<{ item: SocialListeningItem; taskId: string }>(
      'social.listening.item.create_followup_task',
      { id: testRes.itemId, title: 'Goi lai khach phan nan' },
      { actor: asUser(member), orgId },
    );
    expect(followup.taskId).toBeTruthy();
    expect(followup.item.taskId).toBe(followup.taskId);

    // 7. Remove source -> item survives with source_id = NULL, secret row cascades away.
    await api.execute('social.listening.source.remove', { id: sourceId }, { actor: asUser(owner), orgId });
    const afterDelete = await api.query<{ item: SocialListeningItem }>(
      'social.listening.item.get',
      { id: testRes.itemId },
      { actor: asUser(owner), orgId },
    );
    expect(afterDelete.item.sourceId).toBeNull();
    const secretsLeft = await admin(
      async (c) => (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_social.listening_source_secret WHERE org_id = $1`, [orgId])).rows[0]?.n,
    );
    expect(Number(secretsLeft)).toBe(0);

    // 8. Deleting two same-named webhook sources that shared an external_id must both succeed (orphan unique index is MCP-only).
    const dupIds = [randomUUID(), randomUUID()];
    for (const sid of dupIds) {
      const hk = randomBytes(24).toString('base64url');
      const sec = randomBytes(32).toString('hex');
      const s = vault.seal(sec, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sid });
      await api.execute(
        'social.listening.source.create',
        {
          id: sid,
          kind: 'webhook',
          name: 'Reused Hook Name',
          hookKeyHash: listeningHookKeyHash(hk),
          secretHint: `...${sec.slice(-4)}`,
          sealedSecret: { keyId: s.keyId, envelopeBase64: s.envelope.toString('base64') },
        },
        { actor: asUser(owner), orgId },
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_social.listening_item
             (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, status)
           VALUES ($1, $2, $3, 'webhook', 'Reused Hook Name', 'shared-ext-1', 'google_reviews', 'review', 'Replay item', now(), 'neutral', true, 'webhook', 'open')`,
          [orgId, randomUUID(), sid],
        ),
      );
      await api.execute('social.listening.source.remove', { id: sid }, { actor: asUser(owner), orgId });
    }
    const orphanedShared = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(
            `SELECT count(*) AS n FROM ludy_social.listening_item WHERE org_id = $1 AND source_id IS NULL AND external_id = 'shared-ext-1'`,
            [orgId],
          )
        ).rows[0]?.n,
    );
    expect(Number(orphanedShared)).toBe(2);
  });

  it('enforces the 20-source per-org cap and redacts listening_item PII under PDPL erasure', async () => {
    const owner = await person('owner-pdpl');
    const { orgId } = await createOrg(api, asUser(owner), `PDPL Listen ${randomUUID().slice(0, 6)}`);

    // Fill 20 sources -> 21st must fail with LISTENING_SOURCE_LIMIT.
    for (let i = 0; i < SOCIAL_LISTENING_MAX_SOURCES_PER_ORG; i += 1) {
      await api.execute('social.listening.source.create', { kind: 'mcp', name: `Source ${i + 1}` }, { actor: asUser(owner), orgId });
    }
    await expect(
      api.execute('social.listening.source.create', { kind: 'mcp', name: 'Source 21' }, { actor: asUser(owner), orgId }),
    ).rejects.toThrow(/LISTENING_SOURCE_LIMIT|tối đa 20/);

    // Insert a listening item containing an email + linked person, then run PDPL find & erase.
    const targetEmail = 'pdpl.reviewer@example.com';
    const party = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Thi Review', email: targetEmail },
      { actor: asUser(owner), orgId },
    );

    const itemId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.listening_item
           (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind,
            author_name, author_handle, title, body, external_url, published_at, sentiment,
            triage_note, ai_reason, ai_reply_draft, status, decided_by, decided_at, party_id, tainted, actor_origin, created_by)
         VALUES
           ($1, $2, NULL, 'manual', 'Google Reviews', $3, 'google_reviews', 'review',
            'Tran Thi Review', '@tranthireview', 'Phan hoi don hang', $4, 'https://example.com/rev/99', now(), 'negative',
            'Lien he qua email pdpl.reviewer@example.com', 'Khach phan nan giao cham', 'Xin loi chi Tran Thi Review',
            'acknowledged', $5, now(), $6, true, 'user', $5)`,
        [orgId, itemId, `pdpl-${itemId}`, `Xin ho tro don hang cho ${targetEmail}`, owner, party.partyId],
      ),
    );

    const found = await api.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: targetEmail },
      { actor: asUser(owner), orgId },
    );
    expect(found.matches.some((m) => m.column.startsWith('ludy_social.listening_item.') && m.rowId === itemId)).toBe(true);

    await api.execute(
      'kernel.personal_data.erase',
      { value: targetEmail },
      { actor: asMfa(owner), orgId },
    );

    const after = await admin(
      async (c) =>
        (
          await c.query<{
            author_name: string | null;
            author_handle: string | null;
            title: string | null;
            body: string;
            external_url: string | null;
            triage_note: string | null;
            ai_reason: string | null;
            ai_reply_draft: string | null;
            status: string;
            decided_by: string | null;
          }>(
            `SELECT author_name, author_handle, title, body, external_url, triage_note, ai_reason, ai_reply_draft, status, decided_by
               FROM ludy_social.listening_item WHERE org_id = $1 AND id = $2`,
            [orgId, itemId],
          )
        ).rows[0],
    );
    expect(after).toEqual({
      author_name: null,
      author_handle: null,
      title: null,
      body: '[đã xóa]',
      external_url: null,
      triage_note: null,
      ai_reason: null,
      ai_reply_draft: null,
      status: 'acknowledged',
      decided_by: owner,
    });
  });
});
