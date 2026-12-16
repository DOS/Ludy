// SPDX-License-Identifier: AGPL-3.0-only
// Quote eSign acceptance and SQL quote_guard invariants (#9222, Refs #9093) on PostgreSQL 17:
// - Server-side crm.quote.accept verifies acceptedEnvelopeId via caller-scoped sign.envelope.by_source (same org,
//   matching crm_quote sourceId, status = 'completed', non-stale created_at >= sent_at, and sign app active), while
//   manual acceptedVia = 'esign' without acceptedEnvelopeId still works when sign is disabled or absent.
// - Viewers and non-human actors are refused; contract schema and handler reject acceptedEnvelopeId unless acceptedVia = 'esign'.
// - Database trigger ludy_crm.quote_guard refuses direct SQL tampering of accepted_envelope_id on draft inserts, draft updates,
//   sent transitions, declines, non-esign sales order accepts, and post-accept frozen quotes.
// Part of the invariant suite; imports only package/source code under test and fixtures inside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteDecided, QuoteSent } from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, renderQuotePdf, type QuoteDocumentData } from '@ludy/mod-crm';
import { signQueries } from '@ludy/mod-sign';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ITEM = { kind: 'item' as const, description: 'Dịch vụ phần mềm', unit: 'gói', quantity: '1', unitPrice: '2000000', vatRate: '10%' };

suite('quote eSign acceptance and quote_guard invariants on PostgreSQL (#9222)', () => {
  const dbName = `ludy_test_quote_esign_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let rt: Runtime;
  let rtWithoutSign: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function asTenant<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, { issuer: 'quote-esign-inv', subject: `${name}-${randomUUID()}`, email: `${name}-${randomUUID().slice(0, 8)}@quote-esign-inv.test`, name: null });

  async function makeOrg(label: string) {
    const owner = await person(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${label}`);
    const member = await person(`member-${label}`);
    const viewer = await person(`viewer-${label}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]),
    );
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách hàng ký', 'organization', '0312345679', '12 Lê Lợi') RETURNING id", [orgId])
        .then((r) => r.rows[0]!.id),
    );
    const exec = <T>(userId: string, command: string, input: unknown, runtime: Runtime = rt) =>
      runtime.execute<T>(command, input, { actor: asUser(userId), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const sentQuote = async (): Promise<{ deal: Deal; quote: Quote }> => {
      const deal = await exec<Deal>(member, 'crm.deal.create', { partyId, title: `Cơ hội ${label}`, amount: '2200000', expectedClose: '2026-12-31' });
      const draft = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines: [] });
      const ready = await exec<Quote>(member, 'crm.quote.save', { quoteId: draft.id, version: draft.version, lines: [ITEM] });
      const sent = await exec<QuoteSent>(member, 'crm.quote.send', { quoteId: ready.id, version: ready.version, via: 'link' });
      return { deal, quote: sent.quote };
    };
    const seedEnvelope = async (
      quoteId: string,
      opts: { status?: string; sourceKind?: string; createdAt?: string } = {},
    ) => {
      const doc = await rt.query<QuoteDocumentData>('crm.quote.document', { quoteId }, { actor: asUser(owner), orgId });
      const pdfBytes = renderQuotePdf({
        quote: doc.quote,
        seller: doc.seller,
        buyer: doc.buyer,
        issuedOn: doc.issuedOn,
        logo: null,
      });
      const sha = sha256Hex(pdfBytes);
      return admin(async (c) => {
        const fileId = randomUUID();
        const envId = randomUUID();
        const storageKey = `org/${orgId}/${sha}`;
        const generation = `content:${sha}`;
        await c.query(
          "INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, generation) VALUES ($1, $2, $3, $4, 'quote.pdf', 'application/pdf', $5, 'upload', $6)",
          [orgId, fileId, sha, storageKey, String(pdfBytes.byteLength), generation],
        );
        await c.query(
          "INSERT INTO ludy_sign.envelope (org_id, id, title, status, source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256, certificate_code, completed_at, created_by, created_at) VALUES ($1, $2, 'Hồ sơ báo giá', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, pg_catalog.now()))",
          [
            orgId,
            envId,
            opts.status ?? 'completed',
            opts.sourceKind ?? 'crm_quote',
            quoteId,
            fileId,
            storageKey,
            generation,
            sha,
            opts.status === 'draft' ? null : `CERT-${envId.slice(0, 8)}`,
            opts.status === 'draft' ? null : new Date().toISOString(),
            owner,
            opts.createdAt ?? null,
          ],
        );
        return envId;
      });
    };
    return { orgId, owner, member, viewer, partyId, exec, sentQuote, seedEnvelope };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...signQueries],
    });
    rtWithoutSign = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['sign'] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('verifies acceptedEnvelopeId against org-scoped completed crm_quote envelopes and gates viewers, disabled apps, and uninstalled modules', async () => {
    const a = await makeOrg('A-esign');
    const b = await makeOrg('B-esign');
    const qa = await a.sentQuote();
    const qaOther = await a.sentQuote();
    const qb = await b.sentQuote();

    const envACompleted = await a.seedEnvelope(qa.quote.id, { status: 'completed' });
    const envAOtherQuote = await a.seedEnvelope(qaOther.quote.id, { status: 'completed' });
    const envBCompleted = await b.seedEnvelope(qb.quote.id, { status: 'completed' });

    // Contract + runtime reject non-esign acceptedVia with acceptedEnvelopeId, viewer calls, and system actors.
    await expect(a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedEnvelopeId: envACompleted })).rejects.toBeDefined();
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'chat', acceptedEnvelopeId: envACompleted }),
    ).rejects.toBeDefined();
    await expect(
      a.exec(a.viewer, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envACompleted }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute('crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envACompleted }, { actor: { type: 'system', component: 'test' }, orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org envelope, another quote's envelope, and stale (created before sentAt) envelopes are refused.
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envBCompleted }),
    ).rejects.toMatchObject({ code: 'ACCEPT_ENVELOPE_INVALID', status: 422 });
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envAOtherQuote }),
    ).rejects.toMatchObject({ code: 'ACCEPT_ENVELOPE_INVALID', status: 422 });

    const qStale = await a.sentQuote();
    const envStale = await a.seedEnvelope(qStale.quote.id, { status: 'completed', createdAt: '2020-01-01T00:00:00.000Z' });
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qStale.quote.id, version: qStale.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envStale }),
    ).rejects.toMatchObject({ code: 'ACCEPT_ENVELOPE_STALE', status: 409 });

    // Uninstalled sign module refuses acceptedEnvelopeId (409) while still allowing manual acceptedVia = 'esign' without envelope id.
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envACompleted }, rtWithoutSign),
    ).rejects.toMatchObject({ code: 'ACCEPT_ENVELOPE_UNAVAILABLE', status: 409 });

    // Disabled sign org app refuses acceptedEnvelopeId (MODULE_OFF -> ACCEPT_ENVELOPE_UNAVAILABLE) while manual 'esign' without id stays allowed.
    await a.exec(a.owner, 'kernel.org.set_app', { module: 'sign', enabled: false });
    await expect(
      a.exec(a.member, 'crm.quote.accept', { quoteId: qa.quote.id, version: qa.quote.version, acceptedVia: 'esign', acceptedEnvelopeId: envACompleted }),
    ).rejects.toMatchObject({ code: 'ACCEPT_ENVELOPE_UNAVAILABLE', status: 409 });

    const manualDone = await a.exec<QuoteDecided>(a.member, 'crm.quote.accept', {
      quoteId: qaOther.quote.id,
      version: qaOther.quote.version,
      acceptedVia: 'esign',
    });
    expect(manualDone.status).toBe('accepted');

    // Re-enabling sign lets the valid completed envelope pass and freeze accepted_envelope_id on the quote.
    await a.exec(a.owner, 'kernel.org.set_app', { module: 'sign', enabled: true });
    const done = await a.exec<QuoteDecided>(a.member, 'crm.quote.accept', {
      quoteId: qa.quote.id,
      version: qa.quote.version,
      acceptedVia: 'esign',
      acceptedEnvelopeId: envACompleted,
    });
    expect(done.status).toBe('accepted');
  });

  it('enforces ludy_crm.quote_guard against direct SQL forgery of accepted_envelope_id', async () => {
    const o = await makeOrg('SQL-guard');
    const { deal, quote } = await o.sentQuote();
    const envId = await o.seedEnvelope(quote.id, { status: 'completed' });

    // INSERT as draft with accepted_envelope_id is refused.
    await expect(
      asTenant(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, valid_until, created_by, accepted_envelope_id) VALUES ($1, $2, $3, '2031-01-31', $4, $5)",
          [o.orgId, deal.id, o.partyId, o.member, envId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // UPDATE draft quote or sent->declined setting accepted_envelope_id is refused.
    const draftQuote = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: deal.id, lines: [] });
    await expect(
      asTenant(o.orgId, o.member, (c) =>
        c.query('UPDATE ludy_crm.quote SET accepted_envelope_id = $1 WHERE org_id = $2 AND id = $3', [envId, o.orgId, draftQuote.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asTenant(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_crm.quote SET status = 'declined', decided_at = now(), accepted_envelope_id = $1 WHERE org_id = $2 AND id = $3", [envId, o.orgId, quote.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Direct SQL sent -> accepted with accepted_envelope_id against a non-esign sales order is refused.
    const quoteMeta = await admin((c) =>
      c.query<{ issuer_entity_id: string; party_id: string; deal_id: string }>('SELECT issuer_entity_id, party_id, deal_id FROM ludy_crm.quote WHERE org_id = $1 AND id = $2', [o.orgId, quote.id]),
    ).then((r) => r.rows[0]!);
    await expect(
      asTenant(o.orgId, o.member, async (c) => {
        await c.query(
          "INSERT INTO ludy_crm.sales_order (org_id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, accepted_via, created_by) VALUES ($1, $2, $3, $4, $5, $6, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'x', 'chat', $7)",
          [o.orgId, quote.id, quoteMeta.deal_id, quoteMeta.party_id, quoteMeta.issuer_entity_id, `DH-SQL-${randomUUID().slice(0, 6)}`, o.member],
        );
        await c.query("UPDATE ludy_crm.quote SET status = 'accepted', decided_at = now(), accepted_envelope_id = $1 WHERE org_id = $2 AND id = $3", [
          envId,
          o.orgId,
          quote.id,
        ]);
      }),
    ).rejects.toMatchObject({ code: '42501' });

    // Once legitimately accepted via eSign, accepted_envelope_id stays frozen against direct SQL updates.
    await o.exec<QuoteDecided>(o.member, 'crm.quote.accept', {
      quoteId: quote.id,
      version: quote.version,
      acceptedVia: 'esign',
      acceptedEnvelopeId: envId,
    });
    await expect(
      asTenant(o.orgId, o.member, (c) =>
        c.query('UPDATE ludy_crm.quote SET accepted_envelope_id = $1 WHERE org_id = $2 AND id = $3', [randomUUID(), o.orgId, quote.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
