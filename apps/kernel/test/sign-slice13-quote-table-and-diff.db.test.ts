// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + crove-extract integration tests for eSign Slice 13a (#6721):
// 1. sign.template.instantiate with quoteItems stores server-computed decimal.js totals & __tables,
//    sign.docx_merge.payload returns both variables and tables, and runSignDocxMergeJob renders a valid PDF.
// 2. prefillSignTemplateVariables with crmQuoteId and crmSalesOrderId (AI off deterministic fallback + cross-org 404 isolation).
// 3. compareSignVersions returns word-level inlineSegments, changeTags, and materialCount.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteDecided, QuoteSent } from '@ludy/kernel-contract';
import {
  CredentialVault,
  LocalDiskStore,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  fileKey,
  parseVaultKey,
  putFile,
  sha256Hex,
} from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { compareSignPdfVersions, prefillSignTemplateVariables } from '../src/sign-ai.ts';
import { runSignDocxMergeJob, type SignDocxMergeJob } from '../src/sign-docx-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function buildZip(entries: Array<{ name: string; data: string }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data, 'utf8');
    const body = deflateRawSync(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

function buildQuoteTemplateDocx(): Uint8Array {
  const bodyXml = [
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>BÁO GIÁ - {{customer_name}} ({{quote_number}} / {{order_number}})</w:t></w:r></w:p>',
    '<w:tbl>',
    '  <w:tblGrid><w:gridCol w:w="900"/><w:gridCol w:w="3600"/><w:gridCol w:w="1200"/><w:gridCol w:w="1800"/><w:gridCol w:w="1800"/></w:tblGrid>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:t>STT</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>Hạng mục</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>SL</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>Đơn giá</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>Thành tiền</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:t>{{items.no}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.description}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.qty}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.unit_price}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.line_total}}</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:t>Tổng</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_count}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_subtotal}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_vat_amount}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_grand_total}}</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '</w:tbl>',
    '<w:p><w:r><w:t>Ký xác nhận: {{signature, r1}}</w:t></w:r></w:p>',
  ].join('');
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
    },
  ]);
}

const MINIMAL_PDF = Uint8Array.from(
  Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8'),
);

suite('eSign Slice 13a: quote table instantiate, CRM prefill, and redline diff (#6721)', () => {
  const dbName = `ludy_test_sign_13a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let blobDir: string;
  let store: LocalDiskStore;

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://crove-extract.local',
    fetch: (async (input, init) =>
      Promise.resolve(extractApp.request(input instanceof Request ? input : new Request(input, init)))) as typeof fetch,
  });

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const mergeSystem = { type: 'system' as const, component: 'sign.docx_merge' };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg(label: string) {
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'sign-13a',
      subject: `owner-${label}-${tag}`,
      email: `owner-${label}-${tag}@sign13a.test`,
      name: `Owner ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'sign-13a',
      subject: `member-${label}-${tag}`,
      email: `member-${label}-${tag}@sign13a.test`,
      name: `Member ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label} ${tag}`);
    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [
        orgId,
        member,
      ]),
    );
    return { orgId, owner, member };
  }

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'ludy-sign-13a-blobs-'));
    store = new LocalDiskStore(blobDir);
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    const workerConn = new URL(adminUrl);
    workerConn.username = 'ludy_worker';
    workerConn.password = 'test-worker-pw';

    pool = createPool({ connectionString: appConn.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerConn.toString(), max: 2 });
    db = createDb(pool);
    const registry = {
      commands: [...kernelCommands, ...crmCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...signQueries],
    };
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  async function createQuoteTemplate(orgId: string, userId: string) {
    const docxBytes = buildQuoteTemplateDocx();
    const docxSha = sha256Hex(docxBytes);
    const docxStorageKey = fileKey(orgId, docxSha);
    const docxGeneration = await putFile(store, docxStorageKey, docxBytes, DOCX_MIME, docxSha);

    const pdfSha = sha256Hex(MINIMAL_PDF);
    const pdfStorageKey = fileKey(orgId, pdfSha);
    const pdfGeneration = await putFile(store, pdfStorageKey, MINIMAL_PDF, 'application/pdf', pdfSha);

    const docxIngested = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'bao-gia.docx',
        contentType: DOCX_MIME,
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: docxStorageKey,
        generation: docxGeneration,
        source: 'sign_template_docx',
      },
      { actor: asUser(userId), orgId },
    );

    const pdfIngested = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'bao-gia.pdf',
        contentType: 'application/pdf',
        sizeBytes: MINIMAL_PDF.byteLength,
        sha256: pdfSha,
        storageKey: pdfStorageKey,
        generation: pdfGeneration,
        source: 'sign_document',
      },
      { actor: asUser(userId), orgId },
    );

    const mergeVariables = [
      'customer_name',
      'quote_number',
      'order_number',
      'items.no',
      'items.description',
      'items.qty',
      'items.unit_price',
      'items.line_total',
      'items_count',
      'items_subtotal',
      'items_vat_amount',
      'items_grand_total',
    ];

    const convertJobId = randomUUID();
    await rt.execute(
      'sign.docx_convert.request',
      { jobId: convertJobId, sha256: docxSha, sizeBytes: docxBytes.byteLength },
      { actor: asUser(userId), orgId },
    );
    await workerRt.execute(
      'sign.docx_convert.complete',
      {
        jobId: convertJobId,
        ok: true,
        pdfSha256: pdfSha,
        pdfSizeBytes: MINIMAL_PDF.byteLength,
        pageCount: 1,
        warnings: [],
        detectedVariables: mergeVariables,
      },
      { actor: { type: 'system', component: 'sign.docx_convert' }, orgId },
    );

    const created = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Mẫu báo giá chuẩn',
        sourceFileId: pdfIngested.fileId,
        sourceDocxFileId: docxIngested.fileId,
        sourceDocxSha256: docxSha,
      },
      { actor: asUser(userId), orgId },
    );

    await workerRt.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595.28, heightPt: 841.89, rotation: 0 }],
        detectedTags: [],
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId },
    );

    await rt.execute(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        roles: [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khách hàng',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(userId), orgId },
    );

    await rt.execute(
      'sign.template.update',
      { templateId: created.templateId, status: 'active' },
      { actor: asUser(userId), orgId },
    );

    return {
      templateId: created.templateId,
      docxFileId: docxIngested.fileId,
      docxStorageKey,
      docxGeneration,
      docxSha,
    };
  }

  it('instantiates a template with quoteItems, stores server-computed decimal.js totals & __tables, and merges via worker', async () => {
    const orgA = await setupOrg('inst');
    const tpl = await createQuoteTemplate(orgA.orgId, orgA.owner);

    const instantiated = await rt.execute<{ envelopeId: string; status: string }>(
      'sign.template.instantiate',
      {
        templateId: tpl.templateId,
        recipients: [{ roleKey: 'r1', name: 'Nguyễn Văn A', email: 'a@example.com' }],
        mergeValues: {
          customer_name: 'Công ty TNHH Sao Mai',
          // Client sends stale total; server must overwrite with authoritative decimal.js totals.
          items_grand_total: '1',
        },
        quoteItems: [
          {
            description: 'Gói tư vấn thuế',
            unit: 'gói',
            quantity: '2',
            unitPrice: '5000000',
            discountPercent: '10',
            vatRate: '8',
          },
          {
            description: 'Hỗ trợ khai báo {{signature, r1}}',
            unit: 'tháng',
            quantity: '1',
            unitPrice: '1000000',
            vatRate: '10',
          },
        ],
        quoteCurrency: 'VND',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(instantiated.status).toBe('draft');

    const payload = await workerRt.query<{
      inspectStatus: string;
      pendingMergeValues: Record<string, string>;
      pendingMergeTables?: Record<string, Array<Record<string, string>>>;
    }>(
      'sign.docx_merge.payload',
      { envelopeId: instantiated.envelopeId },
      { actor: mergeSystem, orgId: orgA.orgId },
    );

    expect(payload.inspectStatus).toBe('pending');
    expect(payload.pendingMergeValues.customer_name).toBe('Công ty TNHH Sao Mai');
    expect(payload.pendingMergeValues.items_count).toBe('2');
    // Row1: 10M - 10% = 9M, VAT 8% = 720k; Row2: 1M, VAT 10% = 100k => subtotal 10M, VAT 820k, grand 10.82M
    expect(payload.pendingMergeValues.items_subtotal).toBe('10.000.000');
    expect(payload.pendingMergeValues.items_vat_amount).toBe('820.000');
    expect(payload.pendingMergeValues.items_grand_total).toBe('10.820.000');
    expect(payload.pendingMergeTables?.items).toHaveLength(2);
    expect(payload.pendingMergeTables?.items?.[1]?.description).not.toContain('{{');

    const job: SignDocxMergeJob = {
      orgId: orgA.orgId,
      targetKind: 'docx_merge',
      envelopeId: instantiated.envelopeId,
      templateId: tpl.templateId,
      sourceDocxFileId: tpl.docxFileId,
      sourceDocxStorageKey: tpl.docxStorageKey,
      sourceDocxGeneration: tpl.docxGeneration,
      sourceDocxSha256: tpl.docxSha,
    };

    const workerRes = await runSignDocxMergeJob(
      { runtime: workerRt, store, extract: realExtractClient },
      job,
    );
    expect(workerRes.status).toBe('completed');
    expect(workerRes.pdfSha256).toBeDefined();
  });

  it('prefills quoteItems and decimal.js totals deterministically from crmQuoteId and crmSalesOrderId with AI off and enforces cross-org 404', async () => {
    const orgA = await setupOrg('crm-a');
    const orgB = await setupOrg('crm-b');
    const tplA = await createQuoteTemplate(orgA.orgId, orgA.owner);
    const tplB = await createQuoteTemplate(orgB.orgId, orgB.owner);

    const partyId = await withAdmin((c) =>
      c
        .query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address)
           VALUES ($1, 'Công ty TNHH Hoa Sen', 'organization', 'hoasen@example.com', '0100000000', '99 Nguyễn Huệ, Q1')
           RETURNING id`,
          [orgA.orgId],
        )
        .then((r) => r.rows[0]!.id),
    );

    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId, title: 'Hợp đồng dịch vụ 2026', amount: '12000000', expectedClose: '2026-12-31' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );

    const draftQuote = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: deal.id, lines: [] },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const filledQuote = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draftQuote.id,
        version: draftQuote.version,
        lines: [
          {
            kind: 'item',
            description: 'Gói kế toán trọn gói',
            unit: 'tháng',
            quantity: '3',
            unitPrice: '4000000',
            discountPercent: '0',
            vatRate: '8%',
          },
        ],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const sentQuote = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: filledQuote.id, version: filledQuote.version, via: 'link' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );

    const aiOffPort = { reader: null, budget: new DraftBudget() };
    const noMeter = {
      admit: async () => {
        throw new Error('AI meter must not be called when AI is off');
      },
      record: async () => {
        throw new Error('AI meter must not be called when AI is off');
      },
    };

    const quotePrefill = await prefillSignTemplateVariables({
      ai: aiOffPort,
      runtime: rt,
      orgId: orgA.orgId,
      actor: asUser(orgA.member),
      input: { templateId: tplA.templateId, crmQuoteId: sentQuote.quote.id },
      meter: noMeter,
    });
    expect(quotePrefill.status).toBe('off');
    expect(quotePrefill.proposedByAi).toBe(false);
    expect(quotePrefill.quoteItems).toHaveLength(1);
    expect(quotePrefill.quoteTotals).toEqual({
      subtotal: '12000000',
      vatAmount: '960000',
      grandTotal: '12960000',
      rowCount: 1,
      currency: 'VND',
    });
    expect(quotePrefill.values.items_grand_total).toBe('12.960.000');
    expect(quotePrefill.values.quote_number).toBe(sentQuote.quote.number);

    const accepted = await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: sentQuote.quote.id, version: sentQuote.quote.version },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(accepted.orderId).toBeTruthy();

    const orderPrefill = await prefillSignTemplateVariables({
      ai: aiOffPort,
      runtime: rt,
      orgId: orgA.orgId,
      actor: asUser(orgA.member),
      input: { templateId: tplA.templateId, crmSalesOrderId: accepted.orderId! },
      meter: noMeter,
    });
    expect(orderPrefill.status).toBe('off');
    expect(orderPrefill.quoteItems).toHaveLength(1);
    expect(orderPrefill.quoteTotals?.grandTotal).toBe('12960000');
    expect(orderPrefill.values.order_number).toBe(accepted.orderNumber);

    // USD quote and accepted USD sales order preserve 2-decimal cents and currency (#11194).
    const usdDraft = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: deal.id,
        currency: 'USD',
        lines: [
          {
            kind: 'item',
            description: 'Advisory seat',
            unit: 'seat',
            quantity: '3',
            unitPrice: '10.50',
            discountPercent: '0',
            vatRate: '0%',
          },
        ],
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const usdSent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: usdDraft.id, version: usdDraft.version, via: 'link' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const usdQuotePrefill = await prefillSignTemplateVariables({
      ai: aiOffPort,
      runtime: rt,
      orgId: orgA.orgId,
      actor: asUser(orgA.member),
      input: { templateId: tplA.templateId, crmQuoteId: usdSent.quote.id },
      meter: noMeter,
    });
    // A draft discounted above the org's threshold (#11936) fills no template for a member until it is approved; an owner fills one.
    await rt.execute('crm.quote_setting.set', { validDays: 14, defaultVat: '10%', defaultTerms: null, discountApprovalThresholdPct: '10' }, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const held = await rt.execute<Quote>(
      'crm.quote.save',
      { dealId: deal.id, lines: [{ kind: 'item', description: 'Gói năm', unit: 'gói', quantity: '1', unitPrice: '1000000', discountPercent: '40', vatRate: '8%' }] },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const prefillHeld = (userId: string) =>
      prefillSignTemplateVariables({ ai: aiOffPort, runtime: rt, orgId: orgA.orgId, actor: asUser(userId), input: { templateId: tplA.templateId, crmQuoteId: held.id }, meter: noMeter });
    await expect(prefillHeld(orgA.member)).rejects.toMatchObject({ code: 'QUOTE_DISCOUNT_APPROVAL_REQUIRED' });
    expect((await prefillHeld(orgA.owner)).quoteItems).toHaveLength(1);

    expect(usdQuotePrefill.quoteTotals).toEqual({
      subtotal: '31.50',
      vatAmount: '0.00',
      grandTotal: '31.50',
      rowCount: 1,
      currency: 'USD',
    });
    expect(usdQuotePrefill.values.items_grand_total).toBe('31.50');

    const usdAccepted = await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: usdSent.quote.id, version: usdSent.quote.version },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const usdOrderPrefill = await prefillSignTemplateVariables({
      ai: aiOffPort,
      runtime: rt,
      orgId: orgA.orgId,
      actor: asUser(orgA.member),
      input: { templateId: tplA.templateId, crmSalesOrderId: usdAccepted.orderId! },
      meter: noMeter,
    });
    expect(usdOrderPrefill.quoteTotals).toEqual({
      subtotal: '31.50',
      vatAmount: '0.00',
      grandTotal: '31.50',
      rowCount: 1,
      currency: 'USD',
    });

    // Cross-org isolation: orgB cannot read orgA's quote or sales order.
    await expect(
      prefillSignTemplateVariables({
        ai: aiOffPort,
        runtime: rt,
        orgId: orgB.orgId,
        actor: asUser(orgB.owner),
        input: { templateId: tplB.templateId, crmQuoteId: sentQuote.quote.id },
        meter: noMeter,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('returns word-level inlineSegments, changeTags, and materialCount from compareSignPdfVersions', async () => {
    const orgA = await setupOrg('diff');
    const res = await compareSignPdfVersions({
      ai: { reader: null, budget: new DraftBudget() },
      runtime: rt,
      orgId: orgA.orgId,
      actor: asUser(orgA.owner),
      input: {
        pagesV1: [{ page: 1, text: 'Giá trị hợp đồng là 20.000.000 VND, thanh toán trong 15 days.' }],
        pagesV2: [{ page: 1, text: 'Giá trị hợp đồng là 25.000.000 VND, thanh toán trong 30 days.' }],
        includeAi: false,
      },
      meter: {
        admit: async () => {
          throw new Error('AI meter must not be called when includeAi is false');
        },
        record: async () => {
          throw new Error('AI meter must not be called when includeAi is false');
        },
      },
    });

    expect(res.ai).toBe('off');
    expect(res.diff.stats.modifiedCount).toBe(1);
    expect(res.diff.stats.materialCount).toBe(1);
    const hunk = res.diff.hunks.find((h) => h.kind === 'modified')!;
    expect(hunk).toBeDefined();
    expect(hunk.inlineSegments?.some((s) => s.kind === 'removed' && s.text.includes('20.000.000'))).toBe(true);
    expect(hunk.inlineSegments?.some((s) => s.kind === 'added' && s.text.includes('25.000.000'))).toBe(true);
    expect(hunk.changeTags).toEqual(expect.arrayContaining(['money', 'date', 'term']));
  });
});
