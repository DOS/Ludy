// SPDX-License-Identifier: AGPL-3.0-only
// Authorization, legal-entity scope, and cross-org isolation invariants for Wave 33-3 (#13540):
// - viewer gets 403 FORBIDDEN on financeEinvoicePull.preview before credential fetch.
// - Unassigned or cross-org legalEntityId fails closed with 403 LEGAL_ENTITY_NOT_ALLOWED.
// - Cross-org callers cannot see another organization's e-invoice connections or pull credentials.
// - Cross-org callers cannot trigger or read another organization's lifecycle export blocks on
//   financeEinvoiceLifecycle.checkExport.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import type { EInvoicePullTransport } from '@ludy/einvoice';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../../src/rpc.ts';
import {
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TAX_PREFIX_A = '010010910';
const TAX_CODE_A = `${TAX_PREFIX_A}${enterpriseCheckDigit(TAX_PREFIX_A)}`;
const TAX_PREFIX_SELLER = '030020810';
const SELLER_TAX_CODE = `${TAX_PREFIX_SELLER}${enterpriseCheckDigit(TAX_PREFIX_SELLER)}`;

suite('finance e-invoice pull & lifecycle export authz invariants (#13540, #13596)', () => {
  const dbName = `ludy_inv_einvoice_pull_auth_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = async (name: string) => {
    const email = `${name}-${randomUUID().slice(0, 8)}@einvoice-pull-inv.test`;
    const userId = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: null,
    });
    return { userId, email };
  };

  function makeContext(orgSlug: string, account: { userId: string; email: string }): RpcContext {
    return {
      orgSlug,
      user: {
        userId: account.userId,
        email: account.email,
        name: null,
        aal: 'aal1',
        sessionId: randomUUID(),
        mfaAt: null,
      },
    };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces viewer 403 before credential fetch, entity fail-closed 403, and cross-org isolation on pull preview and lifecycle checkExport', async () => {
    const ownerA = await person('owner-a');
    const scopedMemberA = await person('scoped-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), `EinvoiceInvA ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB.userId), `EinvoiceInvB ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgA.orgId, scopedMemberA.userId, viewerA.userId],
      ),
    );

    const defaultEntityA = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
            [orgA.orgId],
          )
        ).rows[0]?.id as string,
    );
    const branchEntityA = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch Einvoice Inv', 'branch', $2) RETURNING id`,
            [orgA.orgId, ownerA.userId],
          )
        ).rows[0]?.id as string,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: scopedMemberA.userId,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityA,
      },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Seed an active Viettel S-Invoice connection on orgA's default entity and a cancelled portal invoice
    // paired with a posted purchase document so both preview and checkExport have live state to guard.
    const docIdA = randomUUID();
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        const channelId = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
           VALUES ($1, $2, 'einvoice_viettel_sinvoice', $3, 'Viettel Inv Test', 'active', $4)`,
          [orgA.orgId, channelId, TAX_CODE_A, ownerA.userId],
        );
        await c.query(
          `INSERT INTO ludy_finance.einvoice_connection (org_id, legal_entity_id, channel_connection_id, provider, seller_tax_code, last_test_state, last_tested_at, created_by)
           VALUES ($1, $2, $3, 'einvoice_viettel_sinvoice', $4, 'works', pg_catalog.now(), $5)`,
          [orgA.orgId, defaultEntityA, channelId, TAX_CODE_A, ownerA.userId],
        );

        const partyId = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, source_trust)
           VALUES ($1, $2, 'organization', 'Vendor Cancelled Inv', $3, 'user')`,
          [orgA.orgId, partyId, SELLER_TAX_CODE],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', '0000042', '2026-12-10', 'VND', 1000000, 0, 1000000, 'purchase', $4)`,
          [orgA.orgId, docIdA, partyId, defaultEntityA],
        );
        const entryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-12-10', 'Cancelled inv test', 'finance.purchase_document', $3, $4)`,
          [orgA.orgId, entryId, docIdA, defaultEntityA],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6421', 1000000, 0, NULL, $4), ($1, $2, 2, '1111', 0, 1000000, $3, $4)`,
          [orgA.orgId, entryId, partyId, defaultEntityA],
        );

        const fileId = randomUUID();
        const sha = randomUUID().replaceAll('-', '').repeat(2);
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
           VALUES ($1, $2, $3, $4, 'portal-dec.xlsx', 'application/octet-stream', 16, 'import')`,
          [orgA.orgId, fileId, sha, `org/${orgA.orgId}/${sha}`],
        );
        const listId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.portal_invoice_list (org_id, period, file_id, filename, direction, legal_entity_id)
             VALUES ($1, '2026-12', $2, 'portal-dec.xlsx', 'purchase', $3) RETURNING id`,
            [orgA.orgId, fileId, defaultEntityA],
          )
        ).rows[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.portal_invoice_row (org_id, list_id, row_no, seller_tax_code, seller_name, template, series, number, issue_date, subtotal, vat_amount, total, status)
           VALUES ($1, $2, 1, $3, 'Vendor Cancelled Inv', '1', 'C26TAA', '0000042', '2026-12-10', 1000000, 0, 1000000, 'cancelled')`,
          [orgA.orgId, listId, SELLER_TAX_CODE],
        );
        await c.query(
          `UPDATE ludy_finance.portal_invoice_list SET status = 'done', row_count = 1 WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, listId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const credentialSpy = vi.fn(async () => JSON.stringify({ accessToken: 'inv-test-token' }));
    const transport: EInvoicePullTransport = async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(
        JSON.stringify({
          invoices: [
            {
              invoiceId: 'vt-inv-1',
              supplierTaxCode: SELLER_TAX_CODE,
              buyerTaxCode: TAX_CODE_A,
              templateCode: '1',
              invoiceSeri: 'C26TAA',
              invoiceNo: '0000042',
              issueDate: '2026-12-10',
              currency: 'VND',
              totalBeforeTax: '1000000',
              taxAmount: '0',
              total: '1000000',
              invoiceStatus: 'Hóa đơn đã bị hủy',
            },
          ],
          hasMore: false,
        }),
      ),
    });

    const channels = {
      broker: { id: 'env' },
      einvoicePullCredential: credentialSpy,
      einvoicePullTransport: () => transport,
    } as unknown as RpcChannels;
    const handler = createRpcHandler(rt, undefined, channels);

    async function callRpc(path: string, context: RpcContext, input: unknown) {
      const req = new Request(`http://localhost/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      });
      const matched = await handler.handle(req, { prefix: '/api/rpc', context });
      if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
      const json = (await matched.response.json().catch(() => null)) as { json?: unknown } | null;
      return {
        status: matched.response.status,
        body: (json && 'json' in json ? json.json : json) as Record<string, unknown>,
      };
    }

    const previewInput = {
      provider: 'viettel_sinvoice',
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    };

    // 1. Viewer is refused with 403 before credential resolver is invoked.
    const viewerRes = await callRpc(
      'financeEinvoicePull/preview',
      makeContext(orgA.slug, viewerA),
      { ...previewInput, legalEntityId: defaultEntityA },
    );
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.code).toBe('FORBIDDEN');
    expect(credentialSpy).not.toHaveBeenCalled();

    // 2. Entity-scoped member fails closed with 403 LEGAL_ENTITY_NOT_ALLOWED on unassigned entity.
    const scopedPullRes = await callRpc(
      'financeEinvoicePull/preview',
      makeContext(orgA.slug, scopedMemberA),
      { ...previewInput, legalEntityId: defaultEntityA },
    );
    expect(scopedPullRes.status).toBe(403);
    expect(scopedPullRes.body.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');
    expect(credentialSpy).not.toHaveBeenCalled();

    // 3. Cross-org caller fails closed with 403 LEGAL_ENTITY_NOT_ALLOWED on orgA's entity.
    const crossOrgEntityPull = await callRpc(
      'financeEinvoicePull/preview',
      makeContext(orgB.slug, ownerB),
      { ...previewInput, legalEntityId: defaultEntityA },
    );
    expect(crossOrgEntityPull.status).toBe(403);
    expect(crossOrgEntityPull.body.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');
    expect(credentialSpy).not.toHaveBeenCalled();

    // 4. Cross-org caller using its own default entity sees no orgA connection and never fetches orgA credentials.
    const crossOrgOwnPull = await callRpc(
      'financeEinvoicePull/preview',
      makeContext(orgB.slug, ownerB),
      previewInput,
    );
    expect(crossOrgOwnPull.status).toBe(200);
    expect(crossOrgOwnPull.body.state).toBe('unconfigured');
    expect(crossOrgOwnPull.body.items).toEqual([]);
    const crossProviders = crossOrgOwnPull.body.providers as Array<{ configured: boolean }>;
    expect(crossProviders.every((p) => !p.configured)).toBe(true);
    expect(credentialSpy).not.toHaveBeenCalled();

    // 5. Authorized ownerA succeeds (positive control confirming setup is live and read-only).
    const ownerPull = await callRpc(
      'financeEinvoicePull/preview',
      makeContext(orgA.slug, ownerA),
      { ...previewInput, legalEntityId: defaultEntityA },
    );
    expect(ownerPull.status).toBe(200);
    expect(ownerPull.body.state).toBe('ok');
    expect(ownerPull.body.readOnly).toBe(true);
    expect(ownerPull.body.autoWrite).toBe(false);
    expect(credentialSpy).toHaveBeenCalledTimes(1);
    expect(credentialSpy).toHaveBeenCalledWith({
      orgId: orgA.orgId,
      legalEntityId: defaultEntityA,
      provider: 'viettel_sinvoice',
    });

    // 6. Lifecycle export check blocks orgA's cancelled posted document (positive control).
    const ownerLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgA.slug, ownerA),
      { legalEntityId: defaultEntityA, direction: 'purchase', documentIds: [docIdA] },
    );
    expect(ownerLifecycle.status).toBe(200);
    expect(ownerLifecycle.body.blocked).toBe(true);
    expect(ownerLifecycle.body.code).toBe('EINVOICE_LIFECYCLE_EXPORT_BLOCKED');
    expect(ownerLifecycle.body.documentIds).toEqual([docIdA]);

    // 7. Entity-scoped member fails closed with 403 LEGAL_ENTITY_NOT_ALLOWED on checkExport for unassigned entity.
    const scopedLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgA.slug, scopedMemberA),
      { legalEntityId: defaultEntityA, direction: 'purchase', documentIds: [docIdA] },
    );
    expect(scopedLifecycle.status).toBe(403);
    expect(scopedLifecycle.body.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');

    // 8. Cross-org caller fails closed with 403 LEGAL_ENTITY_NOT_ALLOWED on checkExport for orgA's entity.
    const crossEntityLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgB.slug, ownerB),
      { legalEntityId: defaultEntityA, direction: 'purchase', documentIds: [docIdA] },
    );
    expect(crossEntityLifecycle.status).toBe(403);
    expect(crossEntityLifecycle.body.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');

    // 9. Cross-org caller passing orgA's documentIds on its own default entity observes zero orgA records.
    const crossDocLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgB.slug, ownerB),
      { direction: 'purchase', documentIds: [docIdA] },
    );
    expect(crossDocLifecycle.status).toBe(200);
    expect(crossDocLifecycle.body.blocked).toBe(false);
    expect(crossDocLifecycle.body.checkedVoucherCount).toBe(0);
    expect(crossDocLifecycle.body.documentIds).toEqual([]);

    // 10. Range-based lifecycle export check: same-org positive control, then cross-org isolation.
    const ownerRangeLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgA.slug, ownerA),
      { legalEntityId: defaultEntityA, direction: 'purchase', from: '2026-12-01', to: '2026-12-31', useRange: true },
    );
    expect(ownerRangeLifecycle.status).toBe(200);
    expect(ownerRangeLifecycle.body.blocked).toBe(true);
    expect(ownerRangeLifecycle.body.code).toBe('EINVOICE_LIFECYCLE_EXPORT_BLOCKED');
    expect(ownerRangeLifecycle.body.documentIds).toEqual([docIdA]);

    const crossRangeLifecycle = await callRpc(
      'financeEinvoiceLifecycle/checkExport',
      makeContext(orgB.slug, ownerB),
      { direction: 'purchase', from: '2026-12-01', to: '2026-12-31', useRange: true },
    );
    expect(crossRangeLifecycle.status).toBe(200);
    expect(crossRangeLifecycle.body.blocked).toBe(false);
    expect(crossRangeLifecycle.body.checkedVoucherCount).toBe(0);
    expect(crossRangeLifecycle.body.documentIds).toEqual([]);
    expect(credentialSpy).toHaveBeenCalledTimes(1);
  });
});
