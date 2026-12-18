// SPDX-License-Identifier: AGPL-3.0-only
// Database, concurrency, RBAC, SSRF, and PDPL tests for CRM Batch B2B Company Enrichment (#9546) on PostgreSQL 17:
// - 100-company batch scan cap, outbox event emission, and concurrent active-run lock (409);
// - Out-of-transaction worker runner: enterprise MST lookups (caching 24h hits, skipping HKD households)
//   + SSRF-safe HTTPS-only website/logo probes (email/phone scrubbing, http:// & private host blocks, email domain derivation);
// - Live party version & verified_at protection on preview & crm.enrichment.apply, plus erased-party filtering;
// - Recurring schedule RBAC (owner/admin only) & cron sweep + stale run reaper + worker-only definer ACLs;
// - Cross-tenant RLS isolation, REVOKE DELETE, AI-off operation, and ludy_kernel.org_purge cleanup.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  TaxLookupLimiter,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type TaxLookupProvider,
} from '@ludy/kernel';
import type {
  CrmEnrichmentApplyOutput,
  EnrichmentBatchRunGetOutput,
  EnrichmentBatchRunSummary,
  EnrichmentBatchRunsListOutput,
  EnrichmentBatchScheduleOutput,
} from '@ludy/kernel-contract';
import { Runtime, type EgressResponse, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { runCrmEnrichmentBatchJob } from '../src/crm-enrichment-batch.ts';
import { type WebsiteProbeOptions } from '../src/crm-enrichment-website.ts';
import { sweepCrmEnrichmentBatches } from '../src/crm-worker.ts';
import { bindPartyTaxLookupAdapter } from '../src/tax-lookup-casso.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic enterprise & household tax codes (never real customer numbers).
const TAX_VALID_ALPHA = '0101234564';
const TAX_HOUSEHOLD = '0100000002';
const syntheticTaxCode = (i: number) => `010500${String(i).padStart(4, '0')}`;
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

suite('CRM batch & scheduled B2B company enrichment (#9546)', () => {
  const dbName = `ludy_test_crm_enrich_batch_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let app: Runtime;
  let worker: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  const makeIdentity = (tag: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@batch-test.test`,
      name: null,
    });

  async function setupOrg() {
    const owner = await makeIdentity('owner');
    const { orgId } = await createOrg(app, asUser(owner), `Cong ty ${randomUUID().slice(0, 6)}`);
    const admin = await makeIdentity('admin');
    const member = await makeIdentity('member');
    const viewer = await makeIdentity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    await app.execute(
      'kernel.party.tax_lookup_switch.set',
      { enabled: true },
      { actor: asUser(owner, true), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, admin, member, viewer };
  }

  beforeAll(async () => {
    const rootUrl = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: rootUrl.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    rootUrl.pathname = `/${dbName}`;
    adminUrl = rootUrl.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });

    const passwords = { app: `app_${randomUUID()}`, worker: `wrk_${randomUUID()}` };
    await setRolePasswords(adminUrl, { ludy_app: passwords.app, ludy_worker: passwords.worker });

    const roleUrl = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: roleUrl('ludy_app', passwords.app), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', passwords.worker), max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('caps scans at 100 companies, runs outbound MST + HTTPS probes outside DB txs, skips HKD, scrubs PII, and protects verified records', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    // Update Org A tenant email so own domain is never suggested as a client website.
    await adminPool.query("UPDATE ludy_kernel.tenant SET contact_email = 'ops@mytenant.test' WHERE org_id = $1", [orgA.orgId]);

    // Turn on global AI kill switch to prove core batch enrichment works 100% with AI off.
    await adminPool.query("SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test', 'batch-enrichment')");
    try {

    // Setup CRM pipeline so verifiedCo has an open deal (testing highest priority in 100-company batch slice).
    await app.execute('crm.pipeline.setup', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() });
    const stagesA = await app.query<Array<{ id: string; kind: string }>>(
      'crm.stage.list',
      {},
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const openStageA = stagesA.find((s) => s.kind === 'open')!;

    // 1. Create verified company with placeholder address & valid tax code + HTTPS website + open deal.
    const verifiedCo = await app.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      {
        kind: 'organization',
        name: 'Cong ty Alpha B2B',
        taxCode: TAX_VALID_ALPHA,
        address: '1 Old St',
        website: 'https://alpha.example.vn',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'crm.deal.create',
      { partyId: verifiedCo.partyId, title: 'Open B2B Deal', amount: '50000000', stageId: openStageA.id, expectedClose: null },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    // Mark human verified in DB so silent overwrite is refused (matching enrichment.db.test.ts).
    await adminPool.query(
      'UPDATE ludy_kernel.party SET verified_at = now(), verified_by = $2 WHERE org_id = $1 AND id = $3',
      [orgA.orgId, orgA.owner, verifiedCo.partyId],
    );

    // 2. Create company with corporate email only (missing website) -> should derive https://beta.example.vn.
    const betaCo = await app.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      {
        kind: 'organization',
        name: 'Cong ty Beta Domain',
        email: 'hello@beta.example.vn',
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 3. Household business, legacy plain HTTP website, private-IP website, & own-domain company.
    await app.execute(
      'kernel.party.create',
      { kind: 'organization', name: 'Ho Kinh Doanh Minh', taxCode: TAX_HOUSEHOLD },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.party.create',
      { kind: 'organization', name: 'Legacy Http Corp', website: 'http://legacy-http.example.vn' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.party (org_id, id, kind, name, website) VALUES ($1, $2, $3, $4, $5)',
      [orgA.orgId, randomUUID(), 'organization', 'Private Host Corp', 'http://127.0.0.1/admin'],
    );
    await app.execute(
      'kernel.party.create',
      { kind: 'organization', name: 'Own Domain Co', email: 'info@mytenant.test' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.party.create',
      { kind: 'organization', name: 'Freemail Only Co', email: ['ops', 'gmail.com'].join('@') },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    // Cross-site logo theft guard: third-party site pointing icon to alpha.example.vn/logo.png gets null data URI.
    const crossSiteCo = await app.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Evil Offsite Logo Corp', website: 'https://evil.example.net' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 4. Add 105 older companies so total > 100, verifying <= 100 scanned cap while foreground companies stay prioritized.
    for (let i = 0; i < 105; i += 1) {
      await adminPool.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, updated_at) VALUES ($1, $2, $3, $4, $5, now() - interval '10 days')",
        [orgA.orgId, randomUUID(), 'organization', `Extra Company ${i}`, syntheticTaxCode(i)],
      );
    }

    // Viewer refused 403.
    await expect(
      app.execute(
        'crm.enrichment.batch_scan.start',
        { limit: 100, includeMst: true, includeWebsite: true, triggerKind: 'manual' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Non-system refused from forcing 'scheduled'.
    await expect(
      app.execute(
        'crm.enrichment.batch_scan.start',
        { limit: 10, includeMst: true, includeWebsite: true, triggerKind: 'scheduled' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Member starts batch scan -> queued + outbox event emitted.
    const started = await app.execute<EnrichmentBatchRunSummary>(
      'crm.enrichment.batch_scan.start',
      { limit: 100, includeMst: true, includeWebsite: true, triggerKind: 'manual' },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(started.status).toBe('queued');
    expect(started.triggerKind).toBe('manual');

    const { rows: outboxRows } = await adminPool.query<{ type: string; run_id: string }>(
      "SELECT type, payload->>'runId' AS run_id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.enrichment.batch_scan_requested'",
      [orgA.orgId],
    );
    expect(outboxRows.some((r) => r.run_id === started.id)).toBe(true);

    // Concurrent second scan for Org A fails 409 ENRICHMENT_RUN_ALREADY_ACTIVE.
    await expect(
      app.execute(
        'crm.enrichment.batch_scan.start',
        { limit: 20, includeMst: true, includeWebsite: false, triggerKind: 'manual' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_RUN_ALREADY_ACTIVE', status: 409 });

    // Org B is completely independent and can queue concurrently.
    const orgBStart = await app.execute<EnrichmentBatchRunSummary>(
      'crm.enrichment.batch_scan.start',
      { limit: 10, includeMst: true, includeWebsite: true, triggerKind: 'manual' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    expect(orgBStart.status).toBe('queued');

    // Bind fake Casso-style MST lookup & guarded HTTPS probe checking ZERO open DB transactions.
    const taxCalls: string[] = [];
    const probeUrls: string[] = [];
    const assertNoOpenTx = async () => {
      const { rows } = await adminPool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND usename IN ('ludy_worker', 'ludy_app') AND pid <> pg_backend_pid()",
      );
      expect(rows[0]?.n ?? 0).toBe(0);
    };

    const fakeTaxProvider: TaxLookupProvider = {
      id: 'casso',
      async lookup(code) {
        await assertNoOpenTx();
        taxCalls.push(code);
        if (code === TAX_VALID_ALPHA) {
          return {
            found: true,
            taxCode: code,
            name: 'CONG TY CO PHAN ALPHA',
            address: '99 Nguyen Hue, Q1, TP HCM',
            statusText: 'Dang hoat dong',
            source: 'casso',
            household: false,
          };
        }
        if (code === TAX_HOUSEHOLD) {
          return {
            found: true,
            taxCode: code,
            name: 'HO KINH DOANH NGUYEN MINH',
            address: '10 Alley, Hanoi',
            statusText: 'Dang hoat dong',
            source: 'casso',
            household: true,
          };
        }
        return { found: false, taxCode: code, name: null, address: null, statusText: null, source: 'casso' };
      },
    };
    bindPartyTaxLookupAdapter(worker, {
      provider: fakeTaxProvider,
      limiter: new TaxLookupLimiter({ orgPerHour: 200, orgPerDay: 500, memberPerMinute: 200 }),
    });

    const fakeRequest: NonNullable<WebsiteProbeOptions['request']> = async (url): Promise<EgressResponse> => {
      await assertNoOpenTx();
      probeUrls.push(url);
      if (url === 'https://alpha.example.vn/logo.png' || url === 'https://cdn.beta.example.vn/icon.png') {
        return {
          url,
          status: 200,
          contentType: 'image/png',
          body: TINY_PNG,
          truncated: false,
        };
      }
      if (url.startsWith('https://alpha.example.vn')) {
        return {
          url,
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: Buffer.from(
            '<html><head><title>Alpha B2B support@alpha.example.vn</title><meta property="og:site_name" content="Alpha Corp"><meta name="description" content="Call 0909123456 enterprise cloud"><link rel="icon" href="/logo.png"></head></html>',
          ),
          truncated: false,
        };
      }
      if (url.startsWith('https://beta.example.vn')) {
        return {
          url,
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: Buffer.from(
            '<html><head><title>Beta Solutions</title><link rel="apple-touch-icon" href="https://cdn.beta.example.vn/icon.png"></head></html>',
          ),
          truncated: false,
        };
      }
      if (url.startsWith('https://evil.example.net')) {
        return {
          url,
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: Buffer.from(
            '<html><head><title>Evil Site</title><link rel="icon" href="https://alpha.example.vn/logo.png"></head></html>',
          ),
          truncated: false,
        };
      }
      return { url, status: 404, contentType: 'text/html', body: Buffer.alloc(0), truncated: false };
    };

    const done = await runCrmEnrichmentBatchJob(
      {
        runtime: worker,
        defaultTaxLimiter: new TaxLookupLimiter(),
        websiteProbeOptions: { request: fakeRequest, perUserPerMinute: 200, perOrgPerMinute: 200 },
      },
      orgA.orgId,
      started.id,
    );
    expect(done.status).toBe('completed');
    expect(done.scannedCount).toBe(100);
    // Own tenant domain and free webmail domains were never probed; plain HTTP & private IP blocked before network.
    expect(probeUrls.some((u) => u.includes('mytenant.test'))).toBe(false);
    expect(probeUrls.some((u) => u.includes('gmail.com'))).toBe(false);
    expect(probeUrls.some((u) => u.includes('127.0.0.1'))).toBe(false);
    expect(probeUrls.some((u) => u.includes('legacy-http.example.vn'))).toBe(false);
    expect(taxCalls).toContain(TAX_VALID_ALPHA);

    // Household business NEVER stored in tax_lookup_cache.
    const { rows: cacheRows } = await adminPool.query<{ tax_code: string }>(
      'SELECT tax_code FROM ludy_kernel.tax_lookup_cache WHERE org_id = $1 AND tax_code = ANY($2)',
      [orgA.orgId, [TAX_VALID_ALPHA, TAX_HOUSEHOLD]],
    );
    expect(cacheRows.map((r) => r.tax_code)).toEqual([TAX_VALID_ALPHA]);

    // Inspect batch run preview results.
    const detail = await app.query<EnrichmentBatchRunGetOutput>(
      'crm.enrichment.batch_run.get',
      { runId: started.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(detail.run.status).toBe('completed');
    expect(detail.run.logoHitCount).toBeGreaterThanOrEqual(2);

    const alphaItem = detail.items.find((x) => x.partyId === verifiedCo.partyId)!;
    expect(alphaItem.mstFound).toBe(true);
    expect(alphaItem.websiteLogoUrl).toBe('https://alpha.example.vn/logo.png');
    expect(alphaItem.websiteLogoDataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(alphaItem.derivedFromEmailDomain).toBe(false);
    // Email & phone scrubbed from website metadata!
    expect(alphaItem.websiteTitle).toBe('Alpha B2B');
    expect(alphaItem.websiteDescription).toBe('Call enterprise cloud');
    const alphaCandidate = alphaItem.candidates.find((c) => c.field === 'address')!;
    expect(alphaCandidate.isHumanVerified).toBe(true);

    const betaItem = detail.items.find((x) => x.partyId === betaCo.partyId)!;
    expect(betaItem.websiteLogoUrl).toBe('https://cdn.beta.example.vn/icon.png');
    expect(betaItem.websiteLogoDataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(betaItem.derivedFromEmailDomain).toBe(true);
    const betaWebsiteCandidate = betaItem.candidates.find((c) => c.field === 'website')!;
    expect(betaWebsiteCandidate.proposedValue).toBe('https://beta.example.vn/');

    const crossSiteItem = detail.items.find((x) => x.partyId === crossSiteCo.partyId)!;
    expect(crossSiteItem.websiteLogoUrl).toBe('https://alpha.example.vn/logo.png');
    expect(crossSiteItem.websiteLogoDataUrl).toBeNull();

    // Stored DB results keep candidates array empty (recomputed live from party).
    const { rows: storedJsonRows } = await adminPool.query<{ results: Array<{ candidates: unknown[] }> }>(
      'SELECT results FROM ludy_crm.enrichment_run WHERE org_id = $1 AND id = $2',
      [orgA.orgId, started.id],
    );
    expect(storedJsonRows[0]?.results.every((entry) => entry.candidates.length === 0)).toBe(true);

    const householdItem = detail.items.find((x) => x.taxCode === TAX_HOUSEHOLD);
    expect(householdItem).toBeDefined();
    expect(householdItem?.mstFound).toBe(false);

    // Cross-tenant isolation: Org B cannot read Org A's batch run!
    await expect(
      app.query(
        'crm.enrichment.batch_run.get',
        { runId: started.id },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Human-verified field refuses silent overwrite unless explicitly confirmed.
    await expect(
      app.execute(
        'crm.enrichment.apply',
        {
          items: [
            {
              partyId: alphaCandidate.partyId,
              expectedVersion: alphaCandidate.partyVersion,
              field: 'address',
              value: alphaCandidate.proposedValue,
              source: alphaCandidate.source,
            },
          ],
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    // Approving safe beta website + confirmed verified alpha address succeeds!
    const applied = await app.execute<CrmEnrichmentApplyOutput>(
      'crm.enrichment.apply',
      {
        items: [
          {
            partyId: betaWebsiteCandidate.partyId,
            expectedVersion: betaWebsiteCandidate.partyVersion,
            field: 'website',
            value: betaWebsiteCandidate.proposedValue,
            source: betaWebsiteCandidate.source,
          },
          {
            partyId: alphaCandidate.partyId,
            expectedVersion: alphaCandidate.partyVersion,
            field: 'address',
            value: alphaCandidate.proposedValue,
            source: alphaCandidate.source,
            confirmOverwriteVerified: true,
          },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(applied.appliedCount).toBe(2);

    // PDPL erasure filter: erased party vanishes from batch_run.get AND sweep prunes erased party from results JSONB!
    await adminPool.query("UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2", [
      orgA.orgId,
      betaCo.partyId,
    ]);
    const afterErase = await app.query<EnrichmentBatchRunGetOutput>(
      'crm.enrichment.batch_run.get',
      { runId: started.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(afterErase.items.some((x) => x.partyId === betaCo.partyId)).toBe(false);

    const pruneSweep = await sweepCrmEnrichmentBatches({ runtime: worker, workerDb });
    expect(pruneSweep.prunedRuns).toBeGreaterThanOrEqual(1);
    expect(pruneSweep.scrubbedEntries).toBeGreaterThanOrEqual(1);
    const { rows: afterPruneRows } = await adminPool.query<{ results: Array<{ partyId: string }> }>(
      'SELECT results FROM ludy_crm.enrichment_run WHERE org_id = $1 AND id = $2',
      [orgA.orgId, started.id],
    );
    expect(afterPruneRows[0]?.results.some((entry) => entry.partyId === betaCo.partyId)).toBe(false);
    } finally {
      await adminPool.query("SELECT ludy_kernel.global_kill_switch_set('ai', false, 'test', 'cleanup')");
    }
  });

  it('enforces schedule RBAC, recurring sweep, stale recovery, worker-only definer ACLs, RLS, and org_purge', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    // Member & viewer refused from modifying recurring schedule (owner/admin only).
    await expect(
      app.execute(
        'crm.enrichment.batch_schedule.set',
        { cadence: 'weekly' },
        { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      app.execute(
        'crm.enrichment.batch_schedule.set',
        { cadence: 'weekly' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const sched = await app.execute<EnrichmentBatchScheduleOutput>(
      'crm.enrichment.batch_schedule.set',
      { cadence: 'weekly' },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(sched.cadence).toBe('weekly');
    expect(sched.nextRunAt).not.toBeNull();
    expect(sched.canEdit).toBe(true);

    // Scheduled start refuses ENRICHMENT_SCHEDULE_NOT_DUE while schedule is in the future.
    await expect(
      worker.execute(
        'crm.enrichment.batch_scan.start',
        { limit: 100, includeMst: true, includeWebsite: true, triggerKind: 'scheduled' },
        { actor: { type: 'system', component: 'crm.enrichment.sweep' }, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_SCHEDULE_NOT_DUE', status: 409 });

    // Seed Org A schedule as due now, and insert a stale running run on Org B.
    await adminPool.query(
      "UPDATE ludy_crm.enrichment_schedule SET next_run_at = now() - interval '1 hour' WHERE org_id = $1",
      [orgA.orgId],
    );
    const staleId = randomUUID();
    await adminPool.query(
      "INSERT INTO ludy_crm.enrichment_run (org_id, id, trigger_kind, status, requested_limit, started_at, created_at) VALUES ($1, $2, 'manual', 'running', 10, now() - interval '1 hour', now() - interval '1 hour')",
      [orgB.orgId, staleId],
    );

    const sweep = await sweepCrmEnrichmentBatches({ runtime: worker, workerDb });
    expect(sweep.staleSettled).toBeGreaterThanOrEqual(1);
    expect(sweep.started).toBeGreaterThanOrEqual(1);

    const orgARuns = await app.query<EnrichmentBatchRunsListOutput>(
      'crm.enrichment.batch_runs.list',
      { limit: 10 },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(orgARuns.canStart).toBe(false);
    expect(orgARuns.runs.some((r) => r.triggerKind === 'scheduled' && r.status === 'queued')).toBe(true);

    const orgBRun = await app.query<EnrichmentBatchRunGetOutput>(
      'crm.enrichment.batch_run.get',
      { runId: staleId },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBRun.run.status).toBe('failed');
    expect(orgBRun.run.stopReason).toBe('unavailable');

    // Verify DELETE revoked for ludy_tenant / ludy_app.
    await expect(
      appPool.query('DELETE FROM ludy_crm.enrichment_run WHERE org_id = $1', [orgA.orgId]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      appPool.query('DELETE FROM ludy_crm.enrichment_schedule WHERE org_id = $1', [orgA.orgId]),
    ).rejects.toThrow(/permission denied/);

    // Prepare Org B for org_purge and verify BOTH enrichment_schedule + enrichment_run are deleted cleanly.
    await app.execute(
      'crm.enrichment.batch_schedule.set',
      { cadence: 'off' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgB.orgId]);
      await adminClient.query('COMMIT');
    } finally {
      adminClient.release();
    }
    await adminPool.query(
      "INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES ($1, now() - interval '35 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $4, '{}'::jsonb), ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $5, 'ok', $4, '{\"format\":\"crove.org-export.v2\"}'::jsonb)",
      [orgB.orgId, orgB.owner, randomUUID(), '0'.repeat(64), randomUUID()],
    );
    const workerClient = await workerPool.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1)', [orgB.orgId]);
      const purgeRes = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.enrichment_schedule']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_crm.enrichment_run']).toBeGreaterThanOrEqual(1);
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }
  });
});
