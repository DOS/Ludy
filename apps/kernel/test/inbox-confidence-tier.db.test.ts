// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for deterministic 3-tier confidence scoring in kernel.inbox.list and kernel.inbox.get (#8837):
// verifies ONE single batched override query (zero N+1), strict org_id + legal_entity_id isolation,
// hard caps on high-value / AI-extracted proposals, and preservation of pending R3 approval state.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { JOURNAL_VOUCHER_KIND, VOUCHER_KIND, zCashVoucherProposal, zJournalVoucherProposal, zPurchaseProposal } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function makePurchasePayload(opts: {
  legalEntityId: string;
  extractionMethod: 'einvoice_xml' | 'pdf_text_ai';
  signatureStatus?: 'verified' | 'unverified';
  total: string;
  currency?: string;
  foreign?: {
    currency: string;
    rate: string;
    source: 'invoice' | 'entered';
    subtotal: string;
    vatTotal: string;
    total: string;
  };
  ruleId?: string;
  correctedRuleId?: string;
  invoiceNumber: string;
}) {
  return zPurchaseProposal.parse({
    legalEntityId: opts.legalEntityId,
    sourceFileId: randomUUID(),
    extractionMethod: opts.extractionMethod,
    ...(opts.signatureStatus ? { signature: { status: opts.signatureStatus, reason: null } } : {}),
    seller: { name: 'NCC Confidence Test', taxCode: '0100100100', address: null, email: null, phone: null },
    buyer: { name: 'Cty Mua', taxCode: '0200200200', address: null, email: null, phone: null },
    invoice: {
      template: null,
      series: '1C26TAA',
      number: opts.invoiceNumber,
      issueDate: '2026-11-20',
      currency: opts.currency ?? 'VND',
      paymentMethod: null,
      taxAuthorityCode: null,
      subtotal: opts.total,
      vatTotal: '0',
      total: opts.total,
      ...(opts.foreign ? { foreign: opts.foreign } : {}),
    },
    lines: [
      {
        lineNo: 1,
        description: 'Dich vu van phong',
        unit: 'goi',
        quantity: '1',
        unitPrice: opts.total,
        amount: opts.total,
        vatRate: '0',
        account: '6422',
        reason: 'Rule test',
        accountRule: opts.correctedRuleId
          ? { source: 'user', correctedRuleId: opts.correctedRuleId }
          : opts.ruleId
            ? { source: 'learned', ruleId: opts.ruleId, scope: 'vendor', matchKind: 'description' }
            : { source: 'builtin' },
      },
    ],
    journal: [
      { lineNo: 1, accountCode: '6422', debit: opts.total, credit: '0', memo: 'Expense' },
      { lineNo: 2, accountCode: '331', debit: '0', credit: opts.total, memo: 'Payable' },
    ],
    checks: [],
  });
}

suite('inbox confidence tiering and single-batch override query (#8837)', () => {
  const dbName = `ludy_test_conf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let ownerId = '';
  let orgA = '';
  let orgB = '';
  let orgUsd = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let entityUsd = '';

  const ruleClean = randomUUID();
  const ruleOverriddenInA1 = randomUUID();
  const ruleOverriddenElsewhere = randomUUID();

  const asOwner = () => ({ type: 'user' as const, userId: ownerId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function insertProposal(args: {
    orgId: string;
    legalEntityId: string;
    kind?: string;
    command?: string;
    status: 'pending' | 'executed';
    title: string;
    payload: unknown;
  }): Promise<string> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (id, org_id, legal_entity_id, kind, command, status, title, payload, revision, eligible_approvers, authors)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 1, ARRAY[$9]::uuid[], '[]'::jsonb)`,
        [
          id,
          args.orgId,
          args.legalEntityId,
          args.kind ?? 'finance.purchase',
          args.command ?? 'finance.purchase.record',
          args.status,
          args.title,
          JSON.stringify(args.payload),
          ownerId,
        ],
      );
    });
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

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    ownerId = await upsertIdentity(db, { issuer: 'test', subject: 'conf-owner', email: 'conf-owner@ludy.test', name: 'Owner' });
    ({ orgId: orgA } = await createOrg(rt, asOwner(), 'Org A'));
    ({ orgId: orgB } = await createOrg(rt, asOwner(), 'Org B'));
    ({ orgId: orgUsd } = await createOrg(rt, asOwner(), 'Org USD', undefined, undefined, {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    }));

    await admin(async (c) => {
      const a1 = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgA]);
      entityA1 = a1.rows[0]!.id;
      const b1 = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgB]);
      entityB1 = b1.rows[0]!.id;
      const u1 = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgUsd]);
      entityUsd = u1.rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (id, org_id, name, kind, is_default, created_by) VALUES ($1, $2, 'Entity A2', 'branch', false, $3)`,
        [entityA2, orgA, ownerId],
      );
    });

    // Historical executed proposals in Org A / Entity A1: ruleOverriddenInA1 overridden 2x, confirmed 1x (66.7%).
    await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'executed',
      title: 'Hist confirm A1',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1000000',
        ruleId: ruleOverriddenInA1,
        invoiceNumber: 'H-A1-1',
      }),
    });
    for (const num of ['H-A1-2', 'H-A1-3']) {
      await insertProposal({
        orgId: orgA,
        legalEntityId: entityA1,
        status: 'executed',
        title: `Hist override ${num}`,
        payload: makePurchasePayload({
          legalEntityId: entityA1,
          extractionMethod: 'einvoice_xml',
          signatureStatus: 'verified',
          total: '1000000',
          correctedRuleId: ruleOverriddenInA1,
          invoiceNumber: num,
        }),
      });
    }

    // Historical overrides of ruleOverriddenElsewhere ONLY in Entity A2 and Org B (must NOT leak into Entity A1).
    await insertProposal({
      orgId: orgA,
      legalEntityId: entityA2,
      status: 'executed',
      title: 'Hist override A2',
      payload: makePurchasePayload({
        legalEntityId: entityA2,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1000000',
        correctedRuleId: ruleOverriddenElsewhere,
        invoiceNumber: 'H-A2-1',
      }),
    });
    await insertProposal({
      orgId: orgB,
      legalEntityId: entityB1,
      status: 'executed',
      title: 'Hist override B1',
      payload: makePurchasePayload({
        legalEntityId: entityB1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1000000',
        correctedRuleId: ruleOverriddenElsewhere,
        invoiceNumber: 'H-B1-1',
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('scores proposals deterministically, isolates override history by org_id + legal_entity_id, and runs ONE batched override query', async () => {
    const cleanId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'Clean XML',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1200000',
        ruleId: ruleClean,
        invoiceNumber: 'P-1',
      }),
    });
    const penalizedId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'Overridden Rule XML',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1200000',
        ruleId: ruleOverriddenInA1,
        invoiceNumber: 'P-2',
      }),
    });
    const isolatedId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'Isolated Entity Rule XML',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '1200000',
        ruleId: ruleOverriddenElsewhere,
        invoiceNumber: 'P-3',
      }),
    });
    const highValueId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'High Value XML',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        total: '25000000',
        ruleId: ruleClean,
        invoiceNumber: 'P-4',
      }),
    });
    const pdfAiId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'PDF AI',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'pdf_text_ai',
        total: '1200000',
        ruleId: ruleClean,
        invoiceNumber: 'P-5',
      }),
    });

    // Count how many times the override stats aggregation SQL runs during kernel.inbox.list for 5 proposals.
    let overrideQueryCount = 0;
    const origConnect = pool.connect.bind(pool);
    const patchedConnect = async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
        if (text.includes('correctedRuleId') && text.includes('GROUP BY p.legal_entity_id')) {
          overrideQueryCount += 1;
        }
        return (origQuery as (...a: unknown[]) => unknown)(...args);
      }) as typeof client.query;
      return client;
    };
    pool.connect = patchedConnect as typeof pool.connect;

    let listed: Array<{
      id: string;
      status: string;
      confidenceTier?: string;
      confidenceScore?: string;
      confidenceReasons?: string[];
    }> = [];
    try {
      listed = await rt.query<typeof listed>('kernel.inbox.list', { status: 'pending' }, { actor: asOwner(), orgId: orgA });
    } finally {
      pool.connect = origConnect;
    }

    // Strict zero-N+1 invariant: exactly ONE batched override stats query for the entire page.
    expect(overrideQueryCount).toBe(1);

    const byId = new Map(listed.map((r) => [r.id, r]));

    expect(byId.get(cleanId)?.confidenceTier).toBe('high');
    expect(byId.get(cleanId)?.confidenceScore).toBe('0.98');
    expect(byId.get(cleanId)?.status).toBe('pending'); // high tier NEVER auto-posts

    expect(byId.get(penalizedId)?.confidenceTier).toBe('low');
    expect(byId.get(penalizedId)?.confidenceReasons).toContain('rule_history_overridden');

    // Entity A2 and Org B overrides must NOT leak into Entity A1.
    expect(byId.get(isolatedId)?.confidenceTier).toBe('high');
    expect(byId.get(isolatedId)?.confidenceReasons).not.toContain('rule_history_overridden');

    expect(byId.get(highValueId)?.confidenceTier).toBe('medium');
    expect(byId.get(highValueId)?.confidenceReasons).toContain('high_value_amount');

    expect(byId.get(pdfAiId)?.confidenceTier).toBe('medium');
    expect(byId.get(pdfAiId)?.confidenceReasons).toContain('ai_extracted_pdf');

    // kernel.inbox.get must return the exact same deterministic confidence fields.
    const detail = await rt.query<{
      confidenceTier?: string;
      confidenceScore?: string;
      confidenceReasons?: string[];
    }>('kernel.inbox.get', { id: penalizedId }, { actor: asOwner(), orgId: orgA });
    expect(detail.confidenceTier).toBe('low');
    expect(detail.confidenceScore).toBe(byId.get(penalizedId)?.confidenceScore);
    expect(detail.confidenceReasons).toEqual(byId.get(penalizedId)?.confidenceReasons);
    expect(detail.confidenceReasons).toContain('rule_history_overridden');

    const highValueDetail = await rt.query<{
      confidenceTier?: string;
      confidenceScore?: string;
      confidenceReasons?: string[];
    }>('kernel.inbox.get', { id: highValueId }, { actor: asOwner(), orgId: orgA });
    expect(highValueDetail.confidenceTier).toBe('medium');
    expect(highValueDetail.confidenceScore).toBe(byId.get(highValueId)?.confidenceScore);
    expect(highValueDetail.confidenceReasons).toEqual(byId.get(highValueId)?.confidenceReasons);
    expect(highValueDetail.confidenceReasons).toContain('high_value_amount');
  });

  it('threads bookCurrency into evaluateProposalConfidence consistently across kernel.inbox.list and kernel.inbox.get for USD and foreign-currency proposals (#12750)', async () => {
    const usdHighId = await insertProposal({
      orgId: orgUsd,
      legalEntityId: entityUsd,
      status: 'pending',
      title: 'USD High Value XML 2000',
      payload: makePurchasePayload({
        legalEntityId: entityUsd,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        currency: 'USD',
        total: '2000',
        ruleId: ruleClean,
        invoiceNumber: 'US-HIGH-1',
      }),
    });
    const usdLowId = await insertProposal({
      orgId: orgUsd,
      legalEntityId: entityUsd,
      status: 'pending',
      title: 'USD Below Threshold XML 500',
      payload: makePurchasePayload({
        legalEntityId: entityUsd,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        currency: 'USD',
        total: '500',
        ruleId: ruleClean,
        invoiceNumber: 'US-LOW-1',
      }),
    });
    const usdVoucherId = await insertProposal({
      orgId: orgUsd,
      legalEntityId: entityUsd,
      kind: VOUCHER_KIND,
      command: 'finance.voucher.record',
      status: 'pending',
      title: 'USD Cash Voucher 2000',
      payload: zCashVoucherProposal.parse({
        type: 'cash_payment',
        date: '2026-11-20',
        cashAccount: '1111',
        party: null,
        personName: null,
        description: 'USD office equipment',
        lines: [{ account: '6422', amount: '2000', memo: 'Equipment' }],
        total: '2000',
        legalEntityId: entityUsd,
      }),
    });

    // Verify zero N+1 on ludy_kernel.tenant during kernel.inbox.list across 3 USD proposals.
    let tenantLookupCount = 0;
    const origConnect = pool.connect.bind(pool);
    const patchedConnect = async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
        if (text.includes('ludy_kernel') && text.includes('tenant') && text.includes('base_currency')) {
          tenantLookupCount += 1;
        }
        return (origQuery as (...a: unknown[]) => unknown)(...args);
      }) as typeof client.query;
      return client;
    };
    pool.connect = patchedConnect as typeof pool.connect;

    type InboxConfidenceRow = {
      id: string;
      confidenceTier?: string;
      confidenceScore?: string;
      confidenceReasons?: string[];
    };
    let usdListed: InboxConfidenceRow[] = [];
    try {
      usdListed = await rt.query<InboxConfidenceRow[]>(
        'kernel.inbox.list',
        { status: 'pending' },
        { actor: asOwner(), orgId: orgUsd },
      );
    } finally {
      pool.connect = origConnect;
    }

    expect(tenantLookupCount).toBe(1);
    const usdById = new Map(usdListed.map((r) => [r.id, r]));

    // 2,000 USD >= 1,000 USD threshold -> capped to medium with high_value_amount in BOTH list and detail.
    expect(usdById.get(usdHighId)?.confidenceTier).toBe('medium');
    expect(usdById.get(usdHighId)?.confidenceScore).toBe('0.79');
    expect(usdById.get(usdHighId)?.confidenceReasons).toContain('high_value_amount');

    const usdHighDetail = await rt.query<InboxConfidenceRow>(
      'kernel.inbox.get',
      { id: usdHighId },
      { actor: asOwner(), orgId: orgUsd },
    );
    expect(usdHighDetail.confidenceTier).toBe(usdById.get(usdHighId)?.confidenceTier);
    expect(usdHighDetail.confidenceScore).toBe(usdById.get(usdHighId)?.confidenceScore);
    expect(usdHighDetail.confidenceReasons).toEqual(usdById.get(usdHighId)?.confidenceReasons);

    // 500 USD < 1,000 USD threshold -> remains high without high_value_amount in BOTH list and detail.
    expect(usdById.get(usdLowId)?.confidenceTier).toBe('high');
    expect(usdById.get(usdLowId)?.confidenceScore).toBe('0.98');
    expect(usdById.get(usdLowId)?.confidenceReasons).not.toContain('high_value_amount');

    const usdLowDetail = await rt.query<InboxConfidenceRow>(
      'kernel.inbox.get',
      { id: usdLowId },
      { actor: asOwner(), orgId: orgUsd },
    );
    expect(usdLowDetail.confidenceTier).toBe(usdById.get(usdLowId)?.confidenceTier);
    expect(usdLowDetail.confidenceScore).toBe(usdById.get(usdLowId)?.confidenceScore);
    expect(usdLowDetail.confidenceReasons).toEqual(usdById.get(usdLowId)?.confidenceReasons);

    // Cash voucher carries no payload currency; must use orgUsd's tenant.base_currency = 'USD' in BOTH list and detail.
    expect(usdById.get(usdVoucherId)?.confidenceTier).toBe('medium');
    expect(usdById.get(usdVoucherId)?.confidenceReasons).toContain('high_value_amount');

    const usdVoucherDetail = await rt.query<InboxConfidenceRow>(
      'kernel.inbox.get',
      { id: usdVoucherId },
      { actor: asOwner(), orgId: orgUsd },
    );
    expect(usdVoucherDetail.confidenceTier).toBe(usdById.get(usdVoucherId)?.confidenceTier);
    expect(usdVoucherDetail.confidenceScore).toBe(usdById.get(usdVoucherId)?.confidenceScore);
    expect(usdVoucherDetail.confidenceReasons).toEqual(usdById.get(usdVoucherId)?.confidenceReasons);

    // In a VND org (orgA): an unconverted 2,000 USD invoice awaiting exchange rate evaluates against 1,000 USD,
    // while a converted foreign invoice (2 USD * 25,000 = 50,000 VND) evaluates its booked VND total against 20,000,000 VND.
    const vndUnconvertedUsdId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'VN Org Unconverted 2000 USD Invoice',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        currency: 'USD',
        total: '2000',
        ruleId: ruleClean,
        invoiceNumber: 'VN-FX-UNCONV-1',
      }),
    });
    const vndConvertedSmallUsdId = await insertProposal({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'pending',
      title: 'VN Org Converted 2 USD (50000 VND) Invoice',
      payload: makePurchasePayload({
        legalEntityId: entityA1,
        extractionMethod: 'einvoice_xml',
        signatureStatus: 'verified',
        currency: 'USD',
        total: '50000',
        foreign: {
          currency: 'USD',
          rate: '25000',
          source: 'invoice',
          subtotal: '2',
          vatTotal: '0',
          total: '2',
        },
        ruleId: ruleClean,
        invoiceNumber: 'VN-FX-CONV-1',
      }),
    });

    const vndListed = await rt.query<InboxConfidenceRow[]>(
      'kernel.inbox.list',
      { status: 'pending' },
      { actor: asOwner(), orgId: orgA },
    );
    const vndById = new Map(vndListed.map((r) => [r.id, r]));

    expect(vndById.get(vndUnconvertedUsdId)?.confidenceTier).toBe('medium');
    expect(vndById.get(vndUnconvertedUsdId)?.confidenceReasons).toContain('high_value_amount');

    const vndUnconvertedDetail = await rt.query<InboxConfidenceRow>(
      'kernel.inbox.get',
      { id: vndUnconvertedUsdId },
      { actor: asOwner(), orgId: orgA },
    );
    expect(vndUnconvertedDetail.confidenceTier).toBe('medium');
    expect(vndUnconvertedDetail.confidenceScore).toBe(vndById.get(vndUnconvertedUsdId)?.confidenceScore);
    expect(vndUnconvertedDetail.confidenceReasons).toEqual(vndById.get(vndUnconvertedUsdId)?.confidenceReasons);

    expect(vndById.get(vndConvertedSmallUsdId)?.confidenceTier).toBe('high');
    expect(vndById.get(vndConvertedSmallUsdId)?.confidenceReasons).not.toContain('high_value_amount');

    const vndConvertedDetail = await rt.query<InboxConfidenceRow>(
      'kernel.inbox.get',
      { id: vndConvertedSmallUsdId },
      { actor: asOwner(), orgId: orgA },
    );
    expect(vndConvertedDetail.confidenceTier).toBe('high');
    expect(vndConvertedDetail.confidenceScore).toBe(vndById.get(vndConvertedSmallUsdId)?.confidenceScore);
    expect(vndConvertedDetail.confidenceReasons).toEqual(vndById.get(vndConvertedSmallUsdId)?.confidenceReasons);
  });

  // #13204: the list names the tags an approval would post, so nobody approves a tagged voucher in bulk without seeing them.
  it('lists the distinct effective cost tags of vouchers and invoices, by kind and code only', async () => {
    const voucher = async (title: string, payload: Record<string, unknown>) =>
      insertProposal({
        orgId: orgB,
        legalEntityId: entityB1,
        kind: VOUCHER_KIND,
        command: 'finance.voucher.record',
        status: 'pending',
        title,
        payload: zCashVoucherProposal.parse({
          type: 'cash_payment',
          date: '2026-11-20',
          cashAccount: '1111',
          party: null,
          personName: null,
          description: title,
          total: '300',
          legalEntityId: entityB1,
          ...payload,
        }),
      });
    const project = { kind: 'project', code: 'prj-1', id: randomUUID() };
    const contract = { kind: 'contract', code: 'HD-9' };
    // Line 1 takes the voucher's tag, line 2 names its own, line 3 opts out.
    const mixed = await voucher('Mixed tags', {
      costObject: project,
      lines: [
        { account: '6422', amount: '100' },
        { account: '6422', amount: '100', costObject: contract },
        { account: '6422', amount: '100', costObject: null },
      ],
    });
    const optedOut = await voucher('Every line opted out', { costObject: project, lines: [{ account: '6422', amount: '300', costObject: null }] });
    const untagged = await voucher('No tag', { lines: [{ account: '6422', amount: '300' }] });
    const journal = await insertProposal({
      orgId: orgB,
      legalEntityId: entityB1,
      kind: JOURNAL_VOUCHER_KIND,
      command: 'finance.journal_voucher.record',
      status: 'pending',
      title: 'Journal voucher',
      payload: zJournalVoucherProposal.parse({
        date: '2026-11-20',
        description: 'Journal voucher',
        lines: [
          { account: '6422', party: null, debit: '100', credit: '0', costObject: contract },
          { account: '6421', party: null, debit: '200', credit: '0', costObject: contract },
          { account: '3388', party: null, debit: '0', credit: '300' },
        ],
        total: '300',
        legalEntityId: entityB1,
      }),
    });
    const base = makePurchasePayload({ legalEntityId: entityB1, extractionMethod: 'einvoice_xml', signatureStatus: 'verified', total: '300', invoiceNumber: 'CO-1' });
    const line = base.lines[0]!;
    const invoice = await insertProposal({
      orgId: orgB,
      legalEntityId: entityB1,
      status: 'pending',
      title: 'Tagged invoice',
      payload: zPurchaseProposal.parse({
        ...base,
        lines: [
          { ...line, lineNo: 1, amount: '100', unitPrice: '100', costObject: project },
          { ...line, lineNo: 2, amount: '100', unitPrice: '100', costObject: contract },
          { ...line, lineNo: 3, amount: '100', unitPrice: '100' },
        ],
      }),
    });
    const items = await rt.query<Array<{ id: string; costObjects?: unknown }>>('kernel.inbox.list', { status: 'pending' }, { actor: asOwner(), orgId: orgB });
    const tagsOf = (id: string) => {
      const item = items.find((i) => i.id === id);
      expect(item).toBeDefined();
      return item?.costObjects;
    };
    expect(tagsOf(mixed)).toEqual([contract, { kind: 'project', code: 'PRJ-1' }]);
    expect(tagsOf(optedOut)).toBeUndefined();
    expect(tagsOf(untagged)).toBeUndefined();
    expect(tagsOf(journal)).toEqual([contract]);
    expect(tagsOf(invoice)).toEqual([contract, { kind: 'project', code: 'PRJ-1' }]);
  });

  it('names the currency of an invoice still waiting for its rate, and the book currency once converted (#12347)', async () => {
    const payload = (invoiceNumber: string, total: string) =>
      makePurchasePayload({ legalEntityId: entityA1, extractionMethod: 'einvoice_xml', signatureStatus: 'verified', total, invoiceNumber });
    const waiting = payload('FX-1', '120.50');
    const converted = payload('FX-2', '3000000');
    const add = (title: string, body: unknown) => insertProposal({ orgId: orgA, legalEntityId: entityA1, status: 'pending', title, payload: body });
    const waitingId = await add('USD without a rate', { ...waiting, invoice: { ...waiting.invoice, currency: 'usd' } });
    const convertedId = await add('USD at a rate', {
      ...converted,
      invoice: {
        ...converted.invoice,
        currency: 'USD',
        foreign: { currency: 'USD', rate: '25000', source: 'entered', subtotal: '120', vatTotal: '0', total: '120' },
      },
    });
    const listed = await rt.query<Array<{ id: string; total: string | null; currency?: string | null }>>(
      'kernel.inbox.list',
      { status: 'pending' },
      { actor: asOwner(), orgId: orgA },
    );
    expect(listed.find((r) => r.id === waitingId)).toMatchObject({ total: '120.50', currency: 'USD' });
    expect(listed.find((r) => r.id === convertedId)).toMatchObject({ total: '3000000', currency: null });
  });

  it('names the party of a voucher, an advance and a supplier payment, never one of another org (#12347)', async () => {
    const parties = { a: randomUUID(), b: randomUUID() };
    const ids = await admin(async (c) => {
      for (const [id, org, name] of [[parties.a, orgA, 'NCC Org A'], [parties.b, orgB, 'NCC Org B']]) {
        await c.query(`INSERT INTO ludy_kernel.party (id, org_id, name) VALUES ($1, $2, $3)`, [id, org, name]);
      }
      const add = async (kind: string, payload: unknown): Promise<string> => {
        const id = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.proposal (id, org_id, legal_entity_id, kind, command, status, title, payload, revision, eligible_approvers, authors)
           VALUES ($1, $2, $3, $4::text, $4::text || '.record', 'pending', 'Party test', $5::jsonb, 1, ARRAY[$6]::uuid[], '[]'::jsonb)`,
          [id, orgA, entityA1, kind, JSON.stringify(payload), ownerId],
        );
        return id;
      };
      return {
        voucher: await add('finance.cash_voucher', { party: { name: 'KH Tien Mat' }, personName: 'Nguoi Nop' }),
        person: await add('finance.cash_voucher', { party: null, personName: 'Nguoi Nop' }),
        advance: await add('finance.advance_request', { partyName: 'Nhan Vien' }),
        payment: await add('finance.supplier_payment', { partyId: parties.a }),
        foreign: await add('finance.supplier_payment', { partyId: parties.b }),
        broken: await add('finance.supplier_payment', { partyId: 'not an id' }),
      };
    });
    const listed = await rt.query<Array<{ id: string; partyName?: string | null }>>('kernel.inbox.list', { status: 'pending' }, { actor: asOwner(), orgId: orgA });
    const names = Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, listed.find((r) => r.id === id)?.partyName]));
    expect(names).toEqual({ voucher: 'KH Tien Mat', person: 'Nguoi Nop', advance: 'Nhan Vien', payment: 'NCC Org A', foreign: null, broken: null });
  });
});
