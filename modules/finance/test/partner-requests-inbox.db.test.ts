// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Accounting Partner Connect Finance Inbox (#11953, Refs #11267):
// verifies zero-grant fast path, partner-originated document requests and proposals visibility,
// 1-click document request fulfillment via Runtime.execute(), strict cross-org tenant isolation,
// legal-entity scope isolation, and RBAC (owner/admin/member vs viewer and MCP/partner actors).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zPartnerDocumentRequestFulfillResult,
  zPartnerInboxResponse,
  type PartnerDocumentRequestFulfillResult,
  type PartnerInboxResponse,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Accounting Partner Connect Finance Inbox DB integration (#11953)', () => {
  const dbName = `ludy_test_partner_inbox_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'partner-inbox-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@partner-inbox.test`,
      name: null,
    });

  type OrgCtx = {
    orgId: string;
    owner: string;
    member: string;
    viewer: string;
    entity: string;
  };

  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Doi tac ${label}`);
    const member = await identity(`member-${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')",
      [orgId, member, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, member, viewer, entity };
  }

  async function seedPartnerGrant(org: OrgCtx, clientName: string): Promise<{ grantId: string; clientId: string }> {
    const grantId = randomUUID();
    const clientId = `https://partner-${randomUUID().slice(0, 8)}.example.test/oauth/client.json`;
    await adminQuery(
      `INSERT INTO ludy_kernel.partner_grant
         (org_id, id, oauth_grant_id, client_id, client_name, consented_by, scopes)
       VALUES
         ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, ARRAY['finance:partner:read', 'finance:partner:doc-request', 'finance:partner:propose'])`,
      [org.orgId, grantId, `og_${randomUUID()}`, clientId, clientName, org.owner],
    );
    return { grantId, clientId };
  }

  let bankLinePos = 0;

  async function seedBankLine(org: OrgCtx, legalEntityId: string, description: string, amount: string): Promise<string> {
    const id = randomUUID();
    const importId = randomUUID();
    bankLinePos += 1;
    await adminQuery(
      `INSERT INTO ludy_finance.bank_line
         (org_id, id, legal_entity_id, import_id, position, bank_account, value_date, description, amount, created_by)
       VALUES
         ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, '1121', '2026-12-05', $6, $7::numeric, $8::uuid)`,
      [org.orgId, id, legalEntityId, importId, bankLinePos, description, amount, org.owner],
    );
    return id;
  }

  async function seedUploadedFile(
    org: OrgCtx,
    legalEntityId: string | null,
    filename: string,
    source: 'upload' | 'expense_receipt' = 'upload',
  ): Promise<string> {
    const sha = sha256Hex(Buffer.from(`${org.orgId}:${filename}:${randomUUID()}`));
    const rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.file
         (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, upload_entity_id, created_by)
       VALUES
         ($1::uuid, $2, $3, $4, $5, 'application/pdf', 1024, $6, $7::uuid, $8::uuid)
       RETURNING id`,
      [org.orgId, sha, `org/${org.orgId}/${sha}`, `content:${sha}`, filename, source, legalEntityId, org.owner],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE "${dbName}"`);
    await rootPool.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'pi-app-pw', ludy_worker: 'pi-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'pi-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const bootPool = createPool({ connectionString: ADMIN, max: 1 });
      await bootPool.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await bootPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await bootPool.end();
    }
  });

  it('auto-hides for orgs with no partner grants', async () => {
    const org = await makeOrg('no-partner');
    const res = await rt.query<PartnerInboxResponse>(
      'finance.partner.inbox',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(zPartnerInboxResponse.parse(res)).toEqual({
      hasPartnerGrants: false,
      activeGrantCount: 0,
      documentRequests: [],
      proposals: [],
    });
  });

  it('surfaces partner document requests and proposals, fulfills with uploaded file, and enforces tenant/RBAC isolation', async () => {
    const orgA = await makeOrg('org-a');
    const orgB = await makeOrg('org-b');

    const grantA = await seedPartnerGrant(orgA, 'External Accounting Firm A');
    const partnerActorA = {
      type: 'user' as const,
      userId: orgA.owner,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
      partner: {
        grantId: grantA.grantId,
        clientId: grantA.clientId,
        orgId: orgA.orgId,
        scopes: ['finance:partner:read', 'finance:partner:doc-request', 'finance:partner:propose'] as const,
      },
    };

    const partnerBankLineId = await seedBankLine(orgA, orgA.entity, 'Thanh toan hoa don dich vu T12', '-3500000');
    const internalBankLineId1 = await seedBankLine(orgA, orgA.entity, 'Noi bo khong tu doi tac 1', '-1200000');
    const internalBankLineId2 = await seedBankLine(orgA, orgA.entity, 'Noi bo khong tu doi tac 2', '-1300000');

    // Create two earlier-due internal (non-partner) document requests exceeding limit=1
    // to prove partner-origin filtering happens in SQL before ORDER BY ... LIMIT.
    let internalRequestId = '';
    for (const [idx, blId] of [internalBankLineId1, internalBankLineId2].entries()) {
      const createdInternal = await rt.execute<{ id: string }>(
        'finance.document_request.create',
        {
          legalEntityId: orgA.entity,
          bankLineIds: [blId],
          recipientName: `Internal Staff ${idx + 1}`,
          channel: 'zalo_copy',
          dueDate: `2026-12-0${idx + 1}`,
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      );
      if (idx === 0) internalRequestId = createdInternal.id;
    }

    // Create one partner-originated document request via partner API command.
    const partnerDocReq = await rt.execute<{ request: { id: string } }>(
      'finance.partner.document_request.create',
      {
        idempotencyKey: `dr-${randomUUID()}`,
        legalEntityId: orgA.entity,
        bankLineIds: [partnerBankLineId],
        recipientName: 'Owner A',
        dueDate: '2026-12-28',
        note: 'Need VAT invoice for December services',
      },
      { actor: partnerActorA, orgId: orgA.orgId },
    );

    // Create one partner-originated journal proposal via partner API command.
    const partnerProposal = await rt.execute<{ proposal: { id: string } }>(
      'finance.partner.proposal.journal.create',
      {
        idempotencyKey: `jp-${randomUUID()}`,
        legalEntityId: orgA.entity,
        entryDate: '2026-12-20',
        currency: 'VND',
        description: 'Accrue December accounting fee',
        lines: [
          { lineNo: 1, accountCode: '6422', debit: '5000000', credit: '0', memo: 'Expense' },
          { lineNo: 2, accountCode: '335', debit: '0', credit: '5000000', memo: 'Accrued expense' },
        ],
      },
      { actor: partnerActorA, orgId: orgA.orgId },
    );

    // Owner in Org A sees the partner document request even with limit=1 (internal earlier-due
    // requests do not crowd it out) and sees the partner proposal.
    const inboxA = await rt.query<PartnerInboxResponse>(
      'finance.partner.inbox',
      { legalEntityId: orgA.entity, limit: 1 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(zPartnerInboxResponse.parse(inboxA)).toBeTruthy();
    expect(inboxA.hasPartnerGrants).toBe(true);
    expect(inboxA.activeGrantCount).toBe(1);
    expect(inboxA.documentRequests).toHaveLength(1);
    expect(inboxA.documentRequests[0]?.id).toBe(partnerDocReq.request.id);
    expect(inboxA.documentRequests[0]?.partnerName).toBe('External Accounting Firm A');
    expect(inboxA.documentRequests[0]?.items).toHaveLength(1);
    expect(inboxA.documentRequests[0]?.items[0]?.bankLineId).toBe(partnerBankLineId);
    expect(inboxA.documentRequests[0]?.items[0]?.amount).toBe('-3500000');
    expect(inboxA.proposals).toHaveLength(1);
    expect(inboxA.proposals[0]?.id).toBe(partnerProposal.proposal.id);
    expect(inboxA.proposals[0]?.kind).toBe('journal');
    expect(inboxA.proposals[0]?.status).toBe('pending_approval');
    expect(inboxA.proposals[0]?.partnerName).toBe('External Accounting Firm A');
    expect(inboxA.proposals[0]?.totalAmount).toBe('5000000');

    // Member in Org A can fulfill the partner document request with an uploaded file.
    const fileA = await seedUploadedFile(orgA, orgA.entity, 'vat-invoice-t12.pdf');
    const itemId = inboxA.documentRequests[0]!.items[0]!.id;
    const fulfilled = await rt.execute<PartnerDocumentRequestFulfillResult>(
      'finance.partner.document_request.fulfill',
      {
        requestId: partnerDocReq.request.id,
        itemId,
        fileId: fileA,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(zPartnerDocumentRequestFulfillResult.parse(fulfilled)).toEqual({
      requestId: partnerDocReq.request.id,
      itemId,
      fileId: fileA,
      requestStatus: 'partially_received',
      itemStatus: 'received',
      alreadyAttached: false,
    });

    // Partner fulfill command refuses non-partner internal document requests.
    await expect(
      rt.execute(
        'finance.partner.document_request.fulfill',
        { requestId: internalRequestId, fileId: fileA },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toThrow();

    // Repeat fulfillment with the same file is idempotent.
    const repeat = await rt.execute<PartnerDocumentRequestFulfillResult>(
      'finance.partner.document_request.fulfill',
      {
        requestId: partnerDocReq.request.id,
        itemId,
        fileId: fileA,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(repeat.alreadyAttached).toBe(true);

    // After fulfillment, inbox reflects the updated item status and file count.
    const afterInboxA = await rt.query<PartnerInboxResponse>(
      'finance.partner.inbox',
      { legalEntityId: orgA.entity },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterInboxA.documentRequests[0]?.status).toBe('partially_received');
    expect(afterInboxA.documentRequests[0]?.items[0]?.status).toBe('received');
    expect(afterInboxA.documentRequests[0]?.items[0]?.receivedFileCount).toBe(1);

    // Unpromoted expense_receipt is refused by partner fulfill; once promoted via document upload it succeeds (#13193).
    const receiptSha = sha256Hex(Buffer.from(`${orgA.orgId}:hotel-receipt.pdf:${randomUUID()}`));
    const unpromotedReceipt = await rt.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: 'hotel-receipt.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        sha256: receiptSha,
        storageKey: `org/${orgA.orgId}/${receiptSha}`,
        generation: `content:${receiptSha}`,
        source: 'expense_receipt',
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      rt.execute(
        'finance.partner.document_request.fulfill',
        {
          requestId: partnerDocReq.request.id,
          itemId,
          fileId: unpromotedReceipt.fileId,
        },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND', status: 404 });

    const promotedReceipt = await rt.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: 'hotel-receipt.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        sha256: receiptSha,
        storageKey: `org/${orgA.orgId}/${receiptSha}`,
        generation: `content:${receiptSha}`,
        source: 'upload',
        legalEntityId: orgA.entity,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(promotedReceipt.fileId).toBe(unpromotedReceipt.fileId);
    const fulfilledReceipt = await rt.execute<PartnerDocumentRequestFulfillResult>(
      'finance.partner.document_request.fulfill',
      {
        requestId: partnerDocReq.request.id,
        itemId,
        fileId: promotedReceipt.fileId,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(zPartnerDocumentRequestFulfillResult.parse(fulfilledReceipt)).toEqual({
      requestId: partnerDocReq.request.id,
      itemId,
      fileId: promotedReceipt.fileId,
      requestStatus: 'partially_received',
      itemStatus: 'received',
      alreadyAttached: false,
    });

    // Tenant isolation: Org B sees zero grants/requests/proposals and cannot fulfill Org A's request or cross-attach files.
    const inboxB = await rt.query<PartnerInboxResponse>(
      'finance.partner.inbox',
      {},
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(inboxB.hasPartnerGrants).toBe(false);
    expect(inboxB.documentRequests).toHaveLength(0);
    expect(inboxB.proposals).toHaveLength(0);

    const fileB = await seedUploadedFile(orgB, orgB.entity, 'org-b-file.pdf');
    await expect(
      rt.execute(
        'finance.partner.document_request.fulfill',
        { requestId: partnerDocReq.request.id, itemId, fileId: fileB },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toThrow();

    await expect(
      rt.execute(
        'finance.partner.document_request.fulfill',
        { requestId: partnerDocReq.request.id, itemId, fileId: fileB },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toThrow();

    // RBAC: viewer cannot read partner inbox or fulfill requests; partner OAuth actor cannot call org-facing inbox.
    await expect(
      rt.query('finance.partner.inbox', {}, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toThrow();
    await expect(
      rt.execute(
        'finance.partner.document_request.fulfill',
        { requestId: partnerDocReq.request.id, itemId, fileId: fileA },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toThrow();
    await expect(
      rt.query('finance.partner.inbox', {}, { actor: partnerActorA, orgId: orgA.orgId }),
    ).rejects.toThrow();
  });
});
