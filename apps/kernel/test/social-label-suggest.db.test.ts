// SPDX-License-Identifier: AGPL-3.0-only
// Database + RPC integration tests for Uy metered label suggestions (social.posts.suggestLabels, #10318).
// Verifies RBAC, channel-scope isolation on postId, cross-org isolation, kill-switch (AI_STOPPED),
// budget exhaustion (AI_BUDGET_EXHAUSTED), short-circuit zero-call behavior, candidate ID intersection,
// and DraftBudget rate limiting.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { CredentialVault, Runtime, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import { AiBudgetExhaustedError, SocialWriter, type SocialLabelSuggestGenerator } from '@ludy/agent';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { socialDrafter } from '../src/kernel.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-label-suggest-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

suite('Social Uy label suggestions through the API (#10318)', () => {
  const dbName = `ludy_test_social_label_suggest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let apps: Record<'on' | 'noAi' | 'budgetSpent' | 'failing', ReturnType<typeof createHttpApp>>;

  const asked: Parameters<SocialLabelSuggestGenerator>[0][] = [];
  const queuedAnswers: Awaited<ReturnType<SocialLabelSuggestGenerator>>[] = [];
  let defaultAnswer: Awaited<ReturnType<SocialLabelSuggestGenerator>> = { output: { suggestions: [] } };

  const generateLabelSuggestions: SocialLabelSuggestGenerator = async (prompt) => {
    asked.push(prompt);
    return queuedAnswers.length > 0 ? queuedAnswers.shift()! : defaultAnswer;
  };

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@label-suggest.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: randomUUID(), email: 'member-a@label-suggest.test', session: randomUUID(), userId: '' };
  const viewerA: Account = { subject: randomUUID(), email: 'viewer-a@label-suggest.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@label-suggest.test', session: randomUUID(), userId: '' };

  let orgA = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };
  let channelsA: { allowed: string; restricted: string };
  let channelB = '';
  let labelsA: { campaign: string; promo: string; video: string; story: string };
  let labelB = '';
  let postAllowedA = '';
  let postRestrictedA = '';
  let postB = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    path: string,
    token: string,
    input: unknown,
    options: { slug?: string | null; app?: keyof typeof apps } = {},
  ) {
    const slug = options.slug === undefined ? orgA.slug : options.slug;
    const response = await apps[options.app ?? 'on'].request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  async function connection(orgId: string, provider: string, by: string, name: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [orgId, id, provider, `acct-${id.slice(0, 8)}`, name, by],
      ),
    );
    return id;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const kernel = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    const runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernel.commands, ...socialCommands],
      queries: [...kernel.queries, ...socialQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    const writer = new SocialWriter(
      { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      generateLabelSuggestions,
    );
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const store = {} as BlobStore;
    const make = (socialWriter?: ReturnType<typeof socialDrafter>) =>
      createHttpApp({
        config,
        runtime,
        store,
        authenticate: createAuthenticator(config, db),
        pool,
        aiEnabled: true,
        aiMeter: (actor) => memberMeter(runtime, actor, { price: { inputPerMTok: '1.00', outputPerMTok: '2.00' } }),
        channels: { broker: vault, sandbox: true },
        ...(socialWriter ? { socialWriter } : {}),
      });

    const baseDrafter = socialDrafter(writer, null);
    apps = {
      on: make(baseDrafter),
      noAi: make(),
      budgetSpent: make({
        ...baseDrafter,
        suggestLabels: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      }),
      failing: make({
        ...baseDrafter,
        suggestLabels: async () => {
          throw new Error('upstream unavailable');
        },
      }),
    };

    for (const who of [ownerA, memberA, viewerA, ownerB]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, { slug: null });
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }

    const createdA = await rpc('org/create', await tokenFor(ownerA), { name: 'Tiệm Hoa Mai', idempotencyKey: randomUUID() }, { slug: null });
    expect(createdA.status).toBe(200);
    orgA = { slug: String(createdA.body.slug), orgId: String(createdA.body.orgId) };

    const createdB = await rpc('org/create', await tokenFor(ownerB), { name: 'Tiệm Cà Phê B', idempotencyKey: randomUUID() }, { slug: null });
    expect(createdB.status).toBe(200);
    orgB = { slug: String(createdB.body.slug), orgId: String(createdB.body.orgId) };

    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgA.orgId, viewerA.userId]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgA.orgId, memberA.userId]);
    });

    channelsA = {
      allowed: await connection(orgA.orgId, 'facebook_page', ownerA.userId, 'Trang chính'),
      restricted: await connection(orgA.orgId, 'x', ownerA.userId, 'Kênh riêng'),
    };
    channelB = await connection(orgB.orgId, 'facebook_page', ownerB.userId, 'Trang B');

    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)',
        [orgA.orgId, memberA.userId, channelsA.allowed, ownerA.userId],
      ),
    );

    const tokA = await tokenFor(ownerA);
    const tokB = await tokenFor(ownerB);
    const lCamp = await rpc('social/labels/create', tokA, {
      name: 'Tết 2027',
      color: 'red',
      startsOn: '2027-01-20',
      endsOn: '2027-02-15',
      utmCampaign: 'tet-2027',
      utmMedium: 'social',
    });
    const lPromo = await rpc('social/labels/create', tokA, { name: 'Khuyến mãi', color: 'green' });
    const lVideo = await rpc('social/labels/create', tokA, { name: 'Video ngắn', color: 'blue' });
    const lStory = await rpc('social/labels/create', tokA, { name: 'Hậu trường', color: 'teal' });
    const lB = await rpc('social/labels/create', tokB, { name: 'Chiến dịch B', color: 'purple' }, { slug: orgB.slug });
    expect([lCamp.status, lPromo.status, lVideo.status, lStory.status, lB.status]).toEqual([200, 200, 200, 200, 200]);

    labelsA = {
      campaign: String(lCamp.body.labelId),
      promo: String(lPromo.body.labelId),
      video: String(lVideo.body.labelId),
      story: String(lStory.body.labelId),
    };
    labelB = String(lB.body.labelId);

    const pAllowed = await rpc('social/posts/create', tokA, {
      title: 'Bộ quà Tết',
      body: 'Ưu đãi Tết 2027 giảm giá hộp quà.',
      channels: [{ connectionId: channelsA.allowed }],
      labelIds: [labelsA.story],
      idempotencyKey: randomUUID(),
    });
    const pRestricted = await rpc('social/posts/create', tokA, {
      body: 'Bài trên kênh riêng.',
      channels: [{ connectionId: channelsA.restricted }],
      idempotencyKey: randomUUID(),
    });
    const pB = await rpc(
      'social/posts/create',
      tokB,
      {
        body: 'Bài của tổ chức B.',
        channels: [{ connectionId: channelB }],
        idempotencyKey: randomUUID(),
      },
      { slug: orgB.slug },
    );
    expect([pAllowed.status, pRestricted.status, pB.status]).toEqual([200, 200, 200]);
    postAllowedA = String(pAllowed.body.postId);
    postRestrictedA = String(pRestricted.body.postId);
    postB = String(pB.body.postId);

    defaultAnswer = {
      output: {
        suggestions: [
          { labelId: labelsA.campaign, reason: 'Bài đăng giới thiệu ưu đãi Tết.' },
          { labelId: labelsA.promo, reason: 'Có chương trình giảm giá.' },
        ],
      },
    };
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses viewers (403), unconfigured AI (503), and invalid empty input (400) before calling the model', async () => {
    const before = asked.length;
    expect(
      await rpc('social/posts/suggestLabels', await tokenFor(viewerA), { text: 'Ưu đãi Tết 2027', language: 'vi' }),
    ).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });

    expect(
      await rpc('social/posts/suggestLabels', await tokenFor(ownerA), { text: 'Ưu đãi Tết 2027', language: 'vi' }, { app: 'noAi' }),
    ).toMatchObject({ status: 503, body: { code: 'AI_NOT_CONFIGURED' } });

    expect(await rpc('social/posts/suggestLabels', await tokenFor(ownerA), { text: '   ', title: '  ' })).toMatchObject({ status: 400 });
    expect(asked).toHaveLength(before);
  });

  it('enforces channel-scope isolation and cross-org isolation on postId before calling the model', async () => {
    const before = asked.length;
    const tokMember = await tokenFor(memberA);
    const tokOwner = await tokenFor(ownerA);

    // Channel-limited member cannot inspect a post on a restricted channel.
    expect(await rpc('social/posts/suggestLabels', tokMember, { postId: postRestrictedA })).toMatchObject({
      status: 403,
      body: { code: 'CHANNEL_NOT_ALLOWED' },
    });

    // Cross-org postId is not visible (404 POST_NOT_FOUND).
    expect(await rpc('social/posts/suggestLabels', tokOwner, { postId: postB })).toMatchObject({
      status: 404,
      body: { code: 'POST_NOT_FOUND' },
    });
    expect(asked).toHaveLength(before);

    // Allowed postId succeeds for member and excludes already-attached label (labelsA.story) + drops cross-org labelB.
    queuedAnswers.push({
      output: {
        suggestions: [
          { labelId: labelB, reason: 'Cross-org label must be dropped' },
          { labelId: labelsA.story, reason: 'Already attached label must be dropped' },
          { labelId: labelsA.campaign, reason: 'Khớp chiến dịch Tết.' },
          { labelId: labelsA.promo, reason: 'Khớp chương trình khuyến mãi.' },
          { labelId: labelsA.video, reason: 'Nhãn thứ ba hợp lệ.' },
        ],
      },
    });
    const ok = await rpc('social/posts/suggestLabels', tokMember, { postId: postAllowedA, language: 'vi' });
    expect(ok.status).toBe(200);
    expect(ok.body.suggestions).toEqual([
      { labelId: labelsA.campaign, reason: 'Khớp chiến dịch Tết.' },
      { labelId: labelsA.promo, reason: 'Khớp chương trình khuyến mãi.' },
      { labelId: labelsA.video, reason: 'Nhãn thứ ba hợp lệ.' },
    ]);
    expect(asked).toHaveLength(before + 1);
    expect(asked.at(-1)?.prompt).toContain('Bộ quà Tết');
    expect(asked.at(-1)?.prompt).not.toContain(labelsA.story);
  });

  it('refuses with AI_STOPPED (422) when the social kill-switch is engaged, without calling the model', async () => {
    const switchId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
         VALUES ($1, $2, 'module', 'social', 'test label suggest pause', $3)`,
        [orgA.orgId, switchId, ownerA.userId],
      ),
    );
    const before = asked.length;
    try {
      const res = await rpc('social/posts/suggestLabels', await tokenFor(ownerA), { text: 'Ưu đãi Tết 2027', language: 'vi' });
      expect(res).toMatchObject({ status: 422, body: { code: 'AI_STOPPED' } });
      expect(asked).toHaveLength(before);
    } finally {
      await admin((c) =>
        c.query('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1', [switchId, ownerA.userId]),
      );
    }
  });

  it('maps AiBudgetExhaustedError to 422 AI_BUDGET_EXHAUSTED and model failures to 503 AI_LABEL_SUGGEST_FAILED', async () => {
    const tokOwner = await tokenFor(ownerA);
    expect(
      await rpc('social/posts/suggestLabels', tokOwner, { text: 'Ưu đãi Tết 2027', language: 'vi' }, { app: 'budgetSpent' }),
    ).toMatchObject({ status: 422, body: { code: 'AI_BUDGET_EXHAUSTED' } });

    expect(
      await rpc('social/posts/suggestLabels', tokOwner, { text: 'Ưu đãi Tết 2027', language: 'vi' }, { app: 'failing' }),
    ).toMatchObject({ status: 503, body: { code: 'AI_LABEL_SUGGEST_FAILED' } });
  });

  it('short-circuits with 0 model calls when all org labels are excluded, and applies DraftBudget rate limiting', async () => {
    const before = asked.length;
    const tokOwner = await tokenFor(ownerA);
    const allExcluded = await rpc('social/posts/suggestLabels', tokOwner, {
      text: 'Ưu đãi Tết 2027',
      excludeIds: [labelsA.campaign, labelsA.promo, labelsA.video, labelsA.story],
      language: 'vi',
    });
    expect(allExcluded.status).toBe(200);
    expect(allExcluded.body.suggestions).toEqual([]);
    expect(asked).toHaveLength(before);

    // Dedicated org for DraftBudget burst test so other tests' buckets stay unaffected.
    const burstOrg = await rpc('org/create', tokOwner, { name: 'Tiệm Burst', idempotencyKey: randomUUID() }, { slug: null });
    const burstSlug = String(burstOrg.body.slug);
    const burstLabel = await rpc('social/labels/create', tokOwner, { name: 'Nhãn Burst', color: 'blue' }, { slug: burstSlug });
    expect(burstLabel.status).toBe(200);
    let refused: Awaited<ReturnType<typeof rpc>> | null = null;
    let allowed = 0;
    for (let i = 0; i < 10 && !refused; i += 1) {
      const countBefore = asked.length;
      const res = await rpc('social/posts/suggestLabels', tokOwner, { text: 'Bài viết thử ngân sách', language: 'vi' }, { slug: burstSlug });
      if (res.status === 200) {
        allowed += 1;
        expect(asked.length).toBe(countBefore + 1);
      } else {
        refused = res;
        expect(asked.length).toBe(countBefore);
      }
    }
    expect(allowed).toBeGreaterThanOrEqual(1);
    expect(refused).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
  });
});
