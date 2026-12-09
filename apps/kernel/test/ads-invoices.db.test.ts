// SPDX-License-Identifier: AGPL-3.0-only
// Platform-issued monthly billing invoices for Ads slice D (#6735) on real PostgreSQL 17:
// - runAdsSync fetches and records deterministic monthly invoices for sandbox_ads via ads.sync.record_invoices.
// - ads.sync.record_invoices is system-only, idempotently upserts on (org_id, ad_account_id, external_invoice_id),
//   and supports both invoices and negative credit memos.
// - ads.invoices.list filters by fromMonth/toMonth and enforces org isolation.
// - ads.account.delete_history cleans up ludy_ads.ad_invoice rows alongside ad_spend_day and ad_sync_run.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxAdPlatform } from '@ludy/ad-platform';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdInvoiceView } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { runAdsSync } from '../src/ads-sync.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'ads' };

suite('ads platform invoices on PostgreSQL (#6735)', () => {
  const dbName = `ludy_test_ads_invoices_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let broker: CredentialVault;
  let ownerA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    pool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 2 });
    const db = createDb(pool);
    const workerDb = createDb(workerPool);
    broker = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...adsCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
      });
    api = register(db);
    worker = register(workerDb);

    ownerA = await upsertIdentity(db, { issuer: 'test', subject: 'ads-inv-a', email: 'ads-inv-a@example.com', name: 'Owner A' });
    ownerB = await upsertIdentity(db, { issuer: 'test', subject: 'ads-inv-b', email: 'ads-inv-b@example.com', name: 'Owner B' });
    orgA = (await createOrg(api, { type: 'user', userId: ownerA, aal: 'aal1' }, 'Org A')).orgId;
    orgB = (await createOrg(api, { type: 'user', userId: ownerB, aal: 'aal1' }, 'Org B')).orgId;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('syncs sandbox monthly invoices, upserts credit memos, enforces org isolation, and cleans up on delete_history', async () => {
    const fixedNow = () => new Date('2026-11-20T08:00:00Z');
    const sandbox = sandboxAdPlatform(fixedNow);
    const login = sandbox.connect({ displayName: 'Sandbox Invoices', currency: 'VND', key: 'inv-test-1' });
    const sealed = broker.seal(login.secret, { orgId: orgA, provider: login.provider, externalAccountId: login.externalAccountId });
    const connected = await api.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: login.provider,
        externalAccountId: login.externalAccountId,
        displayName: login.displayName,
        scopes: [],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const linked = await api.execute<{ adAccountId: string }>(
      'ads.account.link',
      { connectionId: connected.connectionId },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    await runAdsSync({ runtime: worker, broker, platforms: { sandbox_ads: sandbox }, now: fixedNow }, { orgId: orgA, connectionId: connected.connectionId });

    const synced = await api.query<AdInvoiceView[]>(
      'ads.invoices.list',
      { adAccountId: linked.adAccountId, fromMonth: '2026-09', toMonth: '2026-10' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(synced.map((i) => i.month)).toEqual(['2026-10', '2026-09']);
    expect(synced.every((i) => i.currency === 'VND' && i.invoiceType === 'invoice')).toBe(true);

    // Non-system actors cannot call ads.sync.record_invoices.
    await expect(
      api.execute(
        'ads.sync.record_invoices',
        { adAccountId: linked.adAccountId, invoices: [] },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Idempotent upsert with a credit memo and updated amount.
    await worker.execute(
      'ads.sync.record_invoices',
      {
        adAccountId: linked.adAccountId,
        invoices: [
          {
            externalInvoiceId: 'sbx-inv-2026-10',
            month: '2026-10',
            issueDate: '2026-11-01',
            dueDate: '2026-11-30',
            amount: '9999000',
            currency: 'VND',
            invoiceType: 'invoice',
            pdfUrl: 'https://payments.google.com/invoices/sbx-inv-2026-10.pdf',
          },
          {
            externalInvoiceId: 'sbx-cm-2026-10',
            month: '2026-10',
            issueDate: '2026-11-02',
            dueDate: null,
            amount: '-150000',
            currency: 'VND',
            invoiceType: 'credit_memo',
            pdfUrl: null,
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const octOnly = await api.query<AdInvoiceView[]>(
      'ads.invoices.list',
      { adAccountId: linked.adAccountId, fromMonth: '2026-10', toMonth: '2026-10' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(octOnly).toHaveLength(2);
    expect(octOnly.find((i) => i.externalInvoiceId === 'sbx-inv-2026-10')?.amount).toBe('9999000');
    expect(octOnly.find((i) => i.externalInvoiceId === 'sbx-cm-2026-10')).toMatchObject({
      amount: '-150000',
      invoiceType: 'credit_memo',
    });

    // Cross-org isolation: orgB cannot see orgA's account or invoices.
    await expect(
      api.query('ads.invoices.list', { adAccountId: linked.adAccountId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'ADS_ACCOUNT_NOT_FOUND' });

    // Deleting account history removes platform invoices too.
    await api.execute(
      'ads.account.delete_history',
      { adAccountId: linked.adAccountId },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterDelete = await api.query<AdInvoiceView[]>(
      'ads.invoices.list',
      { adAccountId: linked.adAccountId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterDelete).toEqual([]);
  });
});
