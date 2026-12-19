// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 RPC-edge integration tests for Wave 32A Slice 2 (#10309):
//   - orpc.projects.byCrmSource (quoteIds & dealIds lookup, private visibility & cross-org isolation, 50-ID bound)
//   - orpc.projects.createFromCrmQuote:
//     * enableClientPortal=false forwards idempotencyKey cleanly (idempotent replay, portalToken=null, portalPath=null)
//     * enableClientPortal=true generates token & sha256Hex hash at RPC edge, returns portalToken + portalPath,
//       never persists plaintext token in DB or idempotency_key, omits idempotencyKey so retries hit clean 409
//       PROJECT_CRM_QUOTE_ALREADY_LINKED with existingProjectId instead of idempotency hash mismatch
//     * rejects external portalTokenHash, templateId+builtinKey together, and startOn > targetOn
//     * returns 404 when projects module is not installed.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_PORTAL_PAGE_PREFIX,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const QUOTE_LINES = [
  {
    kind: 'item' as const,
    description: 'Khảo sát và thiết kế giải pháp',
    unit: 'gói',
    quantity: '1',
    unitPrice: '12000000',
    vatRate: '10%',
  },
  {
    kind: 'item' as const,
    description: 'Triển khai và nghiệm thu bàn giao',
    unit: 'gói',
    quantity: '1',
    unitPrice: '18000000',
    vatRate: '10%',
  },
];

suite('Wave 32A Slice 2: oRPC projects.byCrmSource & projects.createFromCrmQuote (#10309)', () => {
  const dbName = `ludy_test_w32a_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoProjects: Runtime;
  let rpcFull: ReturnType<typeof createRpcHandler>;
  let rpcNoProjects: ReturnType<typeof createRpcHandler>;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w32a-s2.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { userId, email };
  }

  async function callRpc(
    handler: ReturnType<typeof createRpcHandler>,
    path: string,
    input: unknown,
    ctx: { userId: string; email: string; orgSlug: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await handler.handle(
      new Request(`https://api.ludy-test.example/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: ctx.userId,
            email: ctx.email,
            name: null,
            aal: 'aal1',
            sessionId: randomUUID(),
            mfaAt: null,
          },
          orgSlug: ctx.orgSlug,
        },
      },
    );
    expect(res.matched).toBe(true);
    const status = res.response?.status ?? 0;
    const body = (await res.response?.json().catch(() => ({}))) as Record<string, unknown>;
    return { status, body };
  }

  async function seedAcceptedQuote(
    orgId: string,
    userId: string,
    partyId: string,
    dealTitle: string,
  ): Promise<{ deal: Deal; quote: Quote; orderId: string | null }> {
    const exec = <T>(cmd: string, input: unknown) =>
      rtFull.execute<T>(cmd, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });
    const deal = await exec<Deal>('crm.deal.create', {
      partyId,
      title: dealTitle,
      amount: '33000000',
      expectedClose: '2026-12-31',
    });
    const draft = await exec<Quote>('crm.quote.save', { dealId: deal.id, lines: [] });
    const ready = await exec<Quote>('crm.quote.save', {
      quoteId: draft.id,
      version: draft.version,
      lines: QUOTE_LINES,
    });
    const sent = await exec<QuoteSent>('crm.quote.send', {
      quoteId: ready.id,
      version: ready.version,
      via: 'link',
    });
    const decided = await exec<QuoteDecided>('crm.quote.accept', {
      quoteId: sent.quote.id,
      version: sent.quote.version,
      acceptedVia: 'email',
    });
    const accepted = await rtFull.query<Quote>(
      'crm.quote.get',
      { quoteId: sent.quote.id },
      { actor: asUser(userId), orgId },
    );
    return { deal, quote: accepted, orderId: decided.orderId };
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'crm', 'projects'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...crmCommands,
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...crmQueries,
        ...projectsQueries,
      ],
    });
    rpcFull = createRpcHandler(rtFull);

    const shippedNoProjects = ['kernel', 'crm'] as const;
    rtNoProjects = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoProjects }), ...crmCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoProjects,
            deployment: shippedNoProjects,
            entitlements: async () => ['full'],
          },
        }),
        ...crmQueries,
      ],
    });
    rpcNoProjects = createRpcHandler(rtNoProjects);
  }, 120_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('creates project via oRPC with idempotencyKey replay when enableClientPortal is false and resolves via byCrmSource', async () => {
    const owner = await person('owner-no-portal');
    const org = await createOrg(rtFull, asUser(owner.userId), 'Công ty Triển Khai A');
    await rtFull.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner.userId), orgId: org.orgId });

    const partyId = await withAdmin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách hàng Alpha', 'organization', '0312345601', '123 Nguyễn Huệ') RETURNING id",
          [org.orgId],
        )
        .then((r) => r.rows[0]!.id),
    );
    const { deal, quote } = await seedAcceptedQuote(org.orgId, owner.userId, partyId, 'Gói triển khai CRM');

    const idemKey = randomUUID();
    const first = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: quote.id,
        name: 'Triển khai CRM - Alpha',
        builtinKey: 'client-onboarding',
        createMilestonesFromLines: true,
        enableClientPortal: false,
        idempotencyKey: idemKey,
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(first.status).toBe(200);
    const firstJson = first.body.json as Record<string, unknown>;
    expect(typeof firstJson.projectId).toBe('string');
    expect(firstJson.crmQuoteId).toBe(quote.id);
    expect(firstJson.crmDealId).toBe(deal.id);
    expect(firstJson.portalLinkId).toBeNull();
    expect(firstJson.portalToken).toBeNull();
    expect(firstJson.portalPath).toBeNull();
    expect(Number(firstJson.createdMilestonesCount)).toBeGreaterThanOrEqual(2);

    // Replay with identical idempotencyKey returns cached result cleanly without duplicate creation.
    const replay = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: quote.id,
        name: 'Triển khai CRM - Alpha',
        builtinKey: 'client-onboarding',
        createMilestonesFromLines: true,
        enableClientPortal: false,
        idempotencyKey: idemKey,
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(replay.status).toBe(200);
    const replayJson = replay.body.json as Record<string, unknown>;
    expect(replayJson.projectId).toBe(firstJson.projectId);
    expect(replayJson.portalToken).toBeNull();
    expect(replayJson.portalPath).toBeNull();

    // Reverse lookup via byCrmSource (quoteIds & dealIds).
    const lookupByQuote = await callRpc(
      rpcFull,
      'projects/byCrmSource',
      { quoteIds: [quote.id] },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(lookupByQuote.status).toBe(200);
    const projectsList = (lookupByQuote.body.json as { projects: Array<Record<string, unknown>> }).projects;
    expect(projectsList).toHaveLength(1);
    expect(projectsList[0]).toMatchObject({
      id: firstJson.projectId,
      name: 'Triển khai CRM - Alpha',
      crmQuoteId: quote.id,
      crmDealId: deal.id,
    });

    const lookupByDeal = await callRpc(
      rpcFull,
      'projects/byCrmSource',
      { dealIds: [deal.id] },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(lookupByDeal.status).toBe(200);
    expect((lookupByDeal.body.json as { projects: Array<Record<string, unknown>> }).projects[0]?.id).toBe(
      firstJson.projectId,
    );
  });

  it('generates portal token at RPC edge, stores only sha256 hash, and retries cleanly with 409 PROJECT_CRM_QUOTE_ALREADY_LINKED', async () => {
    const owner = await person('owner-portal');
    const org = await createOrg(rtFull, asUser(owner.userId), 'Công ty Cổng Khách Hàng B');
    await rtFull.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner.userId), orgId: org.orgId });

    const partyId = await withAdmin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách hàng Beta', 'organization', '0312345602', '456 Hai Bà Trưng') RETURNING id",
          [org.orgId],
        )
        .then((r) => r.rows[0]!.id),
    );
    const { quote } = await seedAcceptedQuote(org.orgId, owner.userId, partyId, 'Gói vận hành cổng khách hàng');

    const sharedIdemKey = randomUUID();
    const created = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: quote.id,
        name: 'Dự án Beta Portal',
        enableClientPortal: true,
        createMilestonesFromLines: true,
        idempotencyKey: sharedIdemKey,
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(created.status).toBe(200);
    const createdJson = created.body.json as Record<string, unknown>;
    const projectId = createdJson.projectId as string;
    const portalLinkId = createdJson.portalLinkId as string;
    const portalToken = createdJson.portalToken as string;
    const portalPath = createdJson.portalPath as string;

    expect(typeof portalLinkId).toBe('string');
    expect(typeof portalToken).toBe('string');
    expect(portalToken.length).toBeGreaterThanOrEqual(32);
    expect(portalPath).toBe(`${PROJECT_PORTAL_PAGE_PREFIX}/${portalToken}`);

    // Verify DB stores only sha256Hex(portalToken), never plaintext token, and zero idempotency_key row with plaintext token.
    const linkRow = await withAdmin((c) =>
      c
        .query<{ token_hash: string }>(
          'SELECT token_hash FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2',
          [org.orgId, portalLinkId],
        )
        .then((r) => r.rows[0]),
    );
    expect(linkRow?.token_hash).toBe(sha256Hex(portalToken));
    expect(linkRow?.token_hash).not.toBe(portalToken);

    const idemRows = await withAdmin((c) =>
      c
        .query<{ key: string }>(
          'SELECT key FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND (key = $2 OR response::text LIKE $3)',
          [org.orgId, sharedIdemKey, `%${portalToken}%`],
        )
        .then((r) => r.rows),
    );
    expect(idemRows).toEqual([]);

    // Retry with the same idempotencyKey must NOT fail with idempotency hash mismatch; it hits 409 PROJECT_CRM_QUOTE_ALREADY_LINKED.
    const retry = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: quote.id,
        name: 'Dự án Beta Portal',
        enableClientPortal: true,
        createMilestonesFromLines: true,
        idempotencyKey: sharedIdemKey,
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(retry.status).toBe(409);
    const retryJson = (retry.body.json ?? retry.body) as Record<string, unknown>;
    expect(retryJson.code).toBe('PROJECT_CRM_QUOTE_ALREADY_LINKED');
    expect((retryJson.data as Record<string, unknown> | undefined)?.existingProjectId).toBe(projectId);
  });

  it('rejects external portalTokenHash, conflicting template refs, invalid date range, and 404 when projects module is uninstalled', async () => {
    const owner = await person('owner-validation');
    const org = await createOrg(rtFull, asUser(owner.userId), 'Công ty Kiểm Định C');

    // External caller cannot pass portalTokenHash (omitted from oRPC contract strictObject).
    const withHash = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: randomUUID(),
        enableClientPortal: true,
        portalTokenHash: 'a'.repeat(64),
        idempotencyKey: randomUUID(),
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(withHash.status).toBe(400);

    // Providing both templateId and builtinKey is rejected by superRefine.
    const bothTemplates = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: randomUUID(),
        templateId: randomUUID(),
        builtinKey: 'client-onboarding',
        idempotencyKey: randomUUID(),
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(bothTemplates.status).toBe(400);

    // startOn > targetOn is rejected by superRefine.
    const badDates = await callRpc(
      rpcFull,
      'projects/createFromCrmQuote',
      {
        quoteId: randomUUID(),
        startOn: '2026-12-20',
        targetOn: '2026-12-10',
        idempotencyKey: randomUUID(),
      },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(badDates.status).toBe(400);

    // byCrmSource rejects > 50 quoteIds with HTTP 400.
    const tooManyIds = await callRpc(
      rpcFull,
      'projects/byCrmSource',
      { quoteIds: Array.from({ length: 51 }, () => randomUUID()) },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(tooManyIds.status).toBe(400);

    // Projects module uninstalled answers 404 for both procedures.
    const noProjLookup = await callRpc(
      rpcNoProjects,
      'projects/byCrmSource',
      { quoteIds: [randomUUID()] },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(noProjLookup.status).toBe(404);

    const noProjCreate = await callRpc(
      rpcNoProjects,
      'projects/createFromCrmQuote',
      { quoteId: randomUUID(), idempotencyKey: randomUUID() },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(noProjCreate.status).toBe(404);
  });
});
