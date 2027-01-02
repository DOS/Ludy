// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained confidentiality redaction, tainted-input validation, zero-leak payload, and
// idempotency isolation invariant suite for Finance Vy -> Ly Packs #2-#14 (#14552).
// Additive sibling to vy-ly-dispatch-auth.db.test.ts (#13376) and vy-ly-dispatch-packs-auth.db.test.ts (#14521).
// Does NOT modify existing base invariant files or modules/finance/src/vy-ly-dispatch.ts.
// Verifies under real PostgreSQL ludy_app:
// - taintedAiInput + decimal.js validation rejects tampered/malformed AI candidate amounts,
//   cross-org/cross-entity/duplicate/bogus candidates, and mismatched payment/document pairs,
//   while forcing proposal.tainted = true and payload.taintedAiInput = true for candidate inputs
//   and sanitizing HTML/bidi/control/em-dash characters from candidate notes.
// - VY_LY_DRAFT_REDACTED_TITLE masking holds across kernel.inbox.list, kernel.inbox.get,
//   kernel.agent.profile.get (pending + activity), kernel.vy.outputs.list, kernel.vy.activity.list
//   (pending + decided), kernel.task.get, kernel.notification.list,
//   kernel.vy.routine.run.proposals, and finance.risk_control.summary for non-admins
//   (member, viewer, and entity-scoped member-role chief accountant on assigned branch), while
//   entity-scoped chief accountant sees zero proposals from unassigned default entity.
// - Zero raw supplier_bank_account secrets (number, holder, bankName, last4, forbidden keys),
//   zero cross-entity IDs/sentinels, and zero cross-org IDs/sentinels appear anywhere in
//   finance.vy_ly_action_draft proposal payloads, titles, or activity rows across Packs #2-#14.
// - idempotencyKey replay isolation across legal entities, users (actor_key + dispatch_lookup
//   + expectedRequest HMAC verification), and orgs, with fail-closed 409 IDEMPOTENCY_CONFLICT.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own DB.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DISPATCH_KINDS,
  VY_LY_DISPATCH_LOOKUP_QUERY,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  zVyLyDraftAckPayload,
  type AgentProfile,
  type FinanceRiskControlSummary,
  type InboxDetail,
  type InboxItem,
  type VyActivityListResult,
  type VyLyDispatchInput,
  type VyLyDispatchResult,
  type VyOutputsListResult,
  type VyRoutineRunProposalsResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PACK_MONTH = '2026-09';
const PACK_AS_OF = '2026-09-15';
const AR_AP_AS_OF = '2026-10-31';

type Pack2To14Kind = Exclude<(typeof VY_LY_DISPATCH_KINDS)[number], 'month_end_close_pack'>;

interface PackSpec {
  readonly num: number;
  readonly kind: Pack2To14Kind;
  readonly buildInput: (legalEntityId: string, idempotencyKey: string) => VyLyDispatchInput;
}

const PACKS_2_TO_14: readonly PackSpec[] = [
  {
    num: 2,
    kind: 'ar_reminder_drafts',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'ar_reminder_drafts',
      stage: 'overdue',
      asOfDate: AR_AP_AS_OF,
      maxCustomers: 10,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 3,
    kind: 'ap_payout_batch_draft',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'ap_payout_batch_draft',
      asOfDate: AR_AP_AS_OF,
      maxItems: 20,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 4,
    kind: 'tax_risk_audit_brief',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'tax_risk_audit_brief',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 5,
    kind: 'recurring_expense_draft_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'recurring_expense_draft_pack',
      month: PACK_MONTH,
      maxTemplates: 20,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 6,
    kind: 'vat_tie_audit_brief',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'vat_tie_audit_brief',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 7,
    kind: 'bank_unmatched_triage_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'bank_unmatched_triage_pack',
      asOfDate: PACK_AS_OF,
      maxLines: 25,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 8,
    kind: 'books_health_and_unusual_entries_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'books_health_and_unusual_entries_pack',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 9,
    kind: 'bad_debt_and_cash_forecast_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: PACK_AS_OF,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 10,
    kind: 'cit_evidence_and_expense_variance_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'cit_evidence_and_expense_variance_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 11,
    kind: 'working_capital_and_inventory_health_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'working_capital_and_inventory_health_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 12,
    kind: 'tax_filing_and_purchase_reconcile_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 13,
    kind: 'close_intelligence_and_cap_guard_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'close_intelligence_and_cap_guard_pack',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
  {
    num: 14,
    kind: 'reconciliation_requests_and_sync_health_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'reconciliation_requests_and_sync_health_pack',
      legalEntityId,
      idempotencyKey,
      taintedAiInput: false,
    }),
  },
];

// Normalized lowercase key names that must never appear in any vy_ly_action_draft payload.
// Note: bank_unmatched_triage_pack uses `bankAccount` strictly for a GL account code (e.g. '1121'),
// never a supplier bank account, so only supplier-bank-specific keys are forbidden here.
const FORBIDDEN_BANK_KEY_NAMES = new Set([
  'accountnumber',
  'numbersealed',
  'numberhash',
  'hashkeyid',
  'accountholder',
  'accountholdersealed',
  'supplierbankaccount',
  'bankaccountid',
  'bankname',
  'iban',
  'swift',
  'last4',
]);

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX64_RE = /\b[0-9a-f]{64}\b/gi;
const HASH_KEYS = new Set(['dispatchRequestHash', 'draftSha256']);

function collectForbiddenKeys(value: unknown, path = '$', found: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectForbiddenKeys(item, `${path}[${idx}]`, found));
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (FORBIDDEN_BANK_KEY_NAMES.has(normalized)) {
        found.push(`${path}.${key}`);
      }
      collectForbiddenKeys(nested, `${path}.${key}`, found);
    }
  }
  return found;
}

function collectNonIdStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value.replace(UUID_RE, '').replace(HEX64_RE, ''));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNonIdStrings(item, out);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (HASH_KEYS.has(key)) continue;
      collectNonIdStrings(nested, out);
    }
  }
  return out;
}

interface SeededSupplierPayment {
  readonly supplierId: string;
  readonly docId: string;
  readonly paymentId: string;
  readonly bankName: string;
  readonly accountHolder: string;
  readonly accountNumber: string;
  readonly last4: string;
}

interface OrgSeed {
  readonly owner: string;
  readonly orgId: string;
  readonly defaultEntity: string;
  readonly branchEntity?: string;
  readonly arDefaultPartyId: string;
  readonly arBranchPartyId?: string;
  readonly apDefault: SeededSupplierPayment;
  readonly apBranch?: SeededSupplierPayment;
}

suite('finance.vy_ly.dispatch Packs #2-#14 confidentiality, tainted-input, and idempotency invariants (#14552)', () => {
  const dbName = `ludy_inv_vy_ly_conf_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-vy-ly-conf-inv', key: randomBytes(32) };

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const mkKey = (tag: string, packNum = 0): string =>
    `inv14552-p${packNum}-${tag}-${randomUUID().slice(0, 8)}`;

  async function expectDomainError(
    promise: Promise<unknown>,
    status: number,
    code: string,
    label: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err, label).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status, label).toBe(status);
      expect(de.code, label).toBe(code);
      return de;
    }
    throw new Error(`Expected DomainError(${status}, ${code}) for ${label} but resolved`);
  }

  async function expectRejected(promise: Promise<unknown>, label: string): Promise<void> {
    let failed = false;
    try {
      await promise;
    } catch {
      failed = true;
    }
    expect(failed, label).toBe(true);
  }

  async function unguarded<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'inv-vy-ly-conf-14552',
      subject: `${name}-${randomUUID()}`,
      email: `${name}-${randomUUID().slice(0, 8)}@vy-ly-conf-inv.test`,
      name: `User ${name}`,
    });

  async function seedOverdueCustomer(
    orgId: string,
    legalEntityId: string,
    name: string,
    amount: string,
    invoiceDate = '2026-08-01',
  ): Promise<string> {
    const partyId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', $3, $4)`,
        [orgId, partyId, name, `ar-${partyId.slice(0, 8)}@example.test`],
      );
      await client.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6::numeric, 0, $6::numeric, 'sale', $7)`,
        [orgId, docId, partyId, `AR-${docId.slice(0, 6)}`, invoiceDate, amount, legalEntityId],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'AR sale seed', 'finance.purchase_document', $4, $5)`,
        [orgId, entryId, invoiceDate, docId, legalEntityId],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', $3::numeric, 0, $4, $5),
                ($1, $2, 2, '511', 0, $3::numeric, NULL, $5)`,
        [orgId, entryId, amount, partyId, legalEntityId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return partyId;
  }

  async function seedApprovedSupplierPayment(params: {
    orgId: string;
    ownerId: string;
    legalEntityId: string;
    supplierName: string;
    amount: string;
    bankName: string;
    accountHolder: string;
    accountNumber: string;
  }): Promise<SeededSupplierPayment> {
    const supplierId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)`,
      [params.orgId, supplierId, params.supplierName],
    );
    await rt.execute(
      'finance.supplier_bank_account.add',
      {
        partyId: supplierId,
        bankName: params.bankName,
        accountHolder: params.accountHolder,
        accountNumber: params.accountNumber,
      },
      { orgId: params.orgId, actor: asMfa(params.ownerId), idempotencyKey: randomUUID() },
    );
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, '2026-10-05', $6::numeric, 0, $6::numeric)`,
        [params.orgId, docId, params.legalEntityId, supplierId, `AP-${docId.slice(0, 6)}`, params.amount],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, '2026-10-05', 'AP purchase seed', 'finance.purchase_document', $4)`,
        [params.orgId, entryId, params.legalEntityId, docId],
      );
      await client.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
                ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
        [params.orgId, entryId, params.amount, params.legalEntityId, supplierId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: docId } },
      { orgId: params.orgId, actor: asMfa(params.ownerId), idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: 1 },
      { orgId: params.orgId, actor: asMfa(params.ownerId), idempotencyKey: randomUUID() },
    );
    const paymentId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND purchase_document_id = $2`,
        [params.orgId, docId],
      )
    ).rows[0]!.id;
    await unguarded((c) =>
      c.query(
        `UPDATE ludy_finance.supplier_payment SET payable_after = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND id = $2`,
        [params.orgId, paymentId],
      ),
    );
    return {
      supplierId,
      docId,
      paymentId,
      bankName: params.bankName,
      accountHolder: params.accountHolder,
      accountNumber: params.accountNumber,
      last4: params.accountNumber.slice(-4),
    };
  }

  let orgA: OrgSeed;
  let orgB: OrgSeed;
  let adminA: string;
  let memberA: string;
  let viewerA: string;
  let accountantA: string;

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
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, dbIds);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    db = createDb(appPool);

    const vault = new CredentialVault([rootKey]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required' as const,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    // Fresh owners keep each user strictly under org_create_per_day = 5.
    const ownerA = await person('owner-a');
    const ownerB = await person('owner-b');
    const { orgId: orgIdA } = await createOrg(rt, asUser(ownerA), `VyLyConfA ${randomUUID().slice(0, 6)}`);
    const { orgId: orgIdB } = await createOrg(rt, asUser(ownerB), `VyLyConfB ${randomUUID().slice(0, 6)}`);

    const defaultEntityA = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgIdA],
      )
    ).rows[0]!.id;
    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Branch VyLy Conf', 'branch', $2) RETURNING id`,
        [orgIdA, ownerA],
      )
    ).rows[0]!.id;
    const defaultEntityB = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgIdB],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled)
       VALUES ($1, 'finance', 'active', true), ($2, 'finance', 'active', true)`,
      [orgIdA, orgIdB],
    );

    // Seed AR and AP rows while each org is still single-owner so supplier_payment approval succeeds.
    const arDefaultPartyId = await seedOverdueCustomer(
      orgIdA,
      defaultEntityA,
      'KH Default Confidential Alpha',
      '1500000',
    );
    const arBranchPartyId = await seedOverdueCustomer(
      orgIdA,
      branchEntityA,
      'KH Branch Confidential Beta',
      '1750000',
    );
    const arOrgBPartyId = await seedOverdueCustomer(
      orgIdB,
      defaultEntityB,
      'KH OrgB Isolated Gamma',
      '1900000',
    );

    const apDefault = await seedApprovedSupplierPayment({
      orgId: orgIdA,
      ownerId: ownerA,
      legalEntityId: defaultEntityA,
      supplierName: 'NCC Default Secret Alpha',
      amount: '2000000',
      bankName: 'Vietcombank SecretA',
      accountHolder: 'CONG TY NCC SECRET HOLDER 9817',
      accountNumber: '9988776655443322',
    });
    const apBranch = await seedApprovedSupplierPayment({
      orgId: orgIdA,
      ownerId: ownerA,
      legalEntityId: branchEntityA,
      supplierName: 'NCC Branch Secret Beta',
      amount: '3100000',
      bankName: 'Techcombank BranchA',
      accountHolder: 'CONG TY NCC BRANCH HOLDER 5521',
      accountNumber: '8877665544331100',
    });
    const apOrgB = await seedApprovedSupplierPayment({
      orgId: orgIdB,
      ownerId: ownerB,
      legalEntityId: defaultEntityB,
      supplierName: 'NCC OrgB Isolated Gamma',
      amount: '4200000',
      bankName: 'BIDV OrgB',
      accountHolder: 'CONG TY NCC ORGB HOLDER 7742',
      accountNumber: '7766554433221199',
    });

    adminA = await person('admin-a');
    memberA = await person('member-a');
    viewerA = await person('viewer-a');
    accountantA = await person('acct-a');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
      [orgIdA, adminA, memberA, viewerA, accountantA],
    );
    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountantA,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntityA,
      },
      { actor: asMfa(ownerA), orgId: orgIdA, idempotencyKey: randomUUID() },
    );

    orgA = {
      owner: ownerA,
      orgId: orgIdA,
      defaultEntity: defaultEntityA,
      branchEntity: branchEntityA,
      arDefaultPartyId,
      arBranchPartyId,
      apDefault,
      apBranch,
    };
    orgB = {
      owner: ownerB,
      orgId: orgIdB,
      defaultEntity: defaultEntityB,
      arDefaultPartyId: arOrgBPartyId,
      apDefault: apOrgB,
    };
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    await dropTestDatabase(ADMIN as string, dbName);
  });

  it('covers all 13 Finance Vy -> Ly packs beyond month_end_close_pack', () => {
    expect(PACKS_2_TO_14).toHaveLength(13);
    const covered = new Set<string>(['month_end_close_pack', ...PACKS_2_TO_14.map((p) => p.kind)]);
    expect(covered).toEqual(new Set(VY_LY_DISPATCH_KINDS));
  });

  it('enforces taintedAiInput, note sanitization, and decimal.js validation against tampered AI candidates', async () => {
    // 1. AR candidates: decimal-equivalent string accepted; forces tainted = true & taintedAiInput = true;
    //    strips HTML tags, bidi Cf characters, control chars, and em dashes from candidate notes.
    const arValid = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: orgA.defaultEntity,
        stage: 'overdue',
        asOfDate: AR_AP_AS_OF,
        candidates: [
          {
            partyId: orgA.arDefaultPartyId,
            expectedTotal: '1500000.00',
            note: '<script>x</script>\u202EFollow\u0000up\u2014carefully',
          },
        ],
        idempotencyKey: mkKey('ar-taint-ok', 2),
        taintedAiInput: false,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(arValid.status).toBe('prepared');
    expect(arValid.tainted).toBe(true);
    expect(arValid.totalAmount).toBe('1500000');
    expect(arValid.createdProposalIds).toHaveLength(1);

    const arRow = (
      await adminPool.query<{ tainted: boolean; payload: unknown }>(
        `SELECT tainted, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, arValid.createdProposalIds[0]!],
      )
    ).rows[0]!;
    expect(arRow.tainted).toBe(true);
    const arPayload = zVyLyDraftAckPayload.parse(arRow.payload);
    expect(arPayload.draftType).toBe('ar_reminder_drafts');
    expect(arPayload.taintedAiInput).toBe(true);
    expect(arPayload.requiresHumanApproval).toBe(true);
    if (arPayload.draftType === 'ar_reminder_drafts') {
      expect(arPayload.outboundSendAllowed).toBe(false);
      expect(arPayload.ledgerPostAllowed).toBe(false);
      const note = arPayload.items[0]?.note ?? '';
      expect(note).not.toContain('<script>');
      expect(note).not.toContain('</script>');
      expect(note).not.toContain('\u202E');
      expect(note).not.toContain('\u0000');
      expect(note).not.toContain('\u2014');
      expect(note).toBe('xFollow up-carefully');
    }

    // Tampered AR amounts rejected by decimal.js exact equality.
    for (const tampered of ['1500000.01', '1499999.99', '1500001']) {
      await expectDomainError(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          {
            kind: 'ar_reminder_drafts',
            legalEntityId: orgA.defaultEntity,
            stage: 'overdue',
            asOfDate: AR_AP_AS_OF,
            candidates: [{ partyId: orgA.arDefaultPartyId, expectedTotal: tampered }],
            idempotencyKey: mkKey('ar-tamper', 2),
          },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
        422,
        'AI_AMOUNT_MISMATCH',
        `AR tampered expectedTotal=${tampered}`,
      );
    }

    // Malformed AR decimal strings rejected at schema boundary.
    for (const bad of ['-1500000', '1.5e6', '0', 'NaN', '1500000.12345']) {
      await expectRejected(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          {
            kind: 'ar_reminder_drafts',
            legalEntityId: orgA.defaultEntity,
            stage: 'overdue',
            asOfDate: AR_AP_AS_OF,
            candidates: [{ partyId: orgA.arDefaultPartyId, expectedTotal: bad }],
            idempotencyKey: mkKey('ar-bad-num', 2),
          },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
        `AR malformed expectedTotal=${bad}`,
      );
    }

    // Cross-org, cross-entity, bogus UUID, and duplicate AR candidates rejected.
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: orgA.defaultEntity,
          stage: 'overdue',
          asOfDate: AR_AP_AS_OF,
          candidates: [{ partyId: orgB.arDefaultPartyId }],
          idempotencyKey: mkKey('ar-xorg', 2),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AR cross-org candidate',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: orgA.defaultEntity,
          stage: 'overdue',
          asOfDate: AR_AP_AS_OF,
          candidates: [{ partyId: orgA.arBranchPartyId! }],
          idempotencyKey: mkKey('ar-xent', 2),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AR cross-entity candidate',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: orgA.defaultEntity,
          stage: 'overdue',
          asOfDate: AR_AP_AS_OF,
          candidates: [{ partyId: randomUUID() }],
          idempotencyKey: mkKey('ar-bogus', 2),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AR bogus UUID candidate',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: orgA.defaultEntity,
          stage: 'overdue',
          asOfDate: AR_AP_AS_OF,
          candidates: [{ partyId: orgA.arDefaultPartyId }, { partyId: orgA.arDefaultPartyId }],
          idempotencyKey: mkKey('ar-dup', 2),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      400,
      'DUPLICATE_CANDIDATE',
      'AR duplicate candidate',
    );

    // 2. AP candidates: decimal-equivalent string accepted; forces tainted = true & taintedAiInput = true.
    const apValid = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ap_payout_batch_draft',
        legalEntityId: orgA.defaultEntity,
        asOfDate: AR_AP_AS_OF,
        candidates: [{ supplierPaymentId: orgA.apDefault.paymentId, expectedAmount: '2000000.00' }],
        idempotencyKey: mkKey('ap-taint-ok', 3),
        taintedAiInput: false,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(apValid.status).toBe('prepared');
    expect(apValid.tainted).toBe(true);
    expect(apValid.totalAmount).toBe('2000000');

    const apRow = (
      await adminPool.query<{ tainted: boolean; payload: unknown }>(
        `SELECT tainted, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, apValid.createdProposalIds[0]!],
      )
    ).rows[0]!;
    expect(apRow.tainted).toBe(true);
    const apPayload = zVyLyDraftAckPayload.parse(apRow.payload);
    expect(apPayload.draftType).toBe('ap_payout_batch_draft');
    expect(apPayload.taintedAiInput).toBe(true);
    if (apPayload.draftType === 'ap_payout_batch_draft') {
      expect(apPayload.bankTransferAllowed).toBe(false);
      expect(apPayload.ledgerPostAllowed).toBe(false);
    }

    // Tampered AP amounts rejected by decimal.js exact equality.
    for (const tampered of ['2000000.01', '1999999.99', '2000001']) {
      await expectDomainError(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          {
            kind: 'ap_payout_batch_draft',
            legalEntityId: orgA.defaultEntity,
            asOfDate: AR_AP_AS_OF,
            candidates: [{ supplierPaymentId: orgA.apDefault.paymentId, expectedAmount: tampered }],
            idempotencyKey: mkKey('ap-tamper', 3),
          },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
        422,
        'AI_AMOUNT_MISMATCH',
        `AP tampered expectedAmount=${tampered}`,
      );
    }

    // Malformed AP decimal strings rejected at schema boundary.
    for (const bad of ['-2000000', '2e6', '0', '2000000.12345']) {
      await expectRejected(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          {
            kind: 'ap_payout_batch_draft',
            legalEntityId: orgA.defaultEntity,
            asOfDate: AR_AP_AS_OF,
            candidates: [{ supplierPaymentId: orgA.apDefault.paymentId, expectedAmount: bad }],
            idempotencyKey: mkKey('ap-bad-num', 3),
          },
          { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
        ),
        `AP malformed expectedAmount=${bad}`,
      );
    }

    // Cross-org, cross-entity, mismatched payment/document pair, and duplicate AP candidates rejected.
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: orgA.defaultEntity,
          asOfDate: AR_AP_AS_OF,
          candidates: [{ supplierPaymentId: orgB.apDefault.paymentId }],
          idempotencyKey: mkKey('ap-xorg', 3),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AP cross-org candidate',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: orgA.defaultEntity,
          asOfDate: AR_AP_AS_OF,
          candidates: [{ supplierPaymentId: orgA.apBranch!.paymentId }],
          idempotencyKey: mkKey('ap-xent', 3),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AP cross-entity candidate',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: orgA.defaultEntity,
          asOfDate: AR_AP_AS_OF,
          candidates: [
            {
              supplierPaymentId: orgA.apDefault.paymentId,
              purchaseDocumentId: orgA.apBranch!.docId,
            },
          ],
          idempotencyKey: mkKey('ap-pair-mismatch', 3),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      422,
      'INVALID_AI_CANDIDATE',
      'AP mismatched payment/document pair',
    );
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: orgA.defaultEntity,
          asOfDate: AR_AP_AS_OF,
          candidates: [
            { supplierPaymentId: orgA.apDefault.paymentId },
            { supplierPaymentId: orgA.apDefault.paymentId },
          ],
          idempotencyKey: mkKey('ap-dup', 3),
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      400,
      'DUPLICATE_CANDIDATE',
      'AP duplicate candidate',
    );
  });

  it('guarantees zero raw supplier_bank_account, cross-entity, and cross-org leaks across Packs #2-#14 payloads and redacts every non-admin surface', async () => {
    const defaultEntityProposals: string[] = [];
    const branchEntityProposals: string[] = [];
    let arDefaultId = '';
    let apDefaultId = '';
    let arBranchId = '';
    let apBranchId = '';

    for (const pack of PACKS_2_TO_14) {
      const defRes = await rt.execute<VyLyDispatchResult>(
        VY_LY_DISPATCH_COMMAND,
        pack.buildInput(orgA.defaultEntity, mkKey('sweep-def', pack.num)),
        { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      expect(defRes.tainted).toBe(true);
      expect(defRes.postedEntriesCreated).toBe(0);
      expect(defRes.outboundSendsCreated).toBe(0);
      expect(defRes.bankTransfersCreated).toBe(0);
      for (const pid of defRes.createdProposalIds) {
        defaultEntityProposals.push(pid);
        if (pack.kind === 'ar_reminder_drafts') arDefaultId = pid;
        if (pack.kind === 'ap_payout_batch_draft') apDefaultId = pid;
      }

      const brRes = await rt.execute<VyLyDispatchResult>(
        VY_LY_DISPATCH_COMMAND,
        pack.buildInput(orgA.branchEntity!, mkKey('sweep-br', pack.num)),
        { actor: asUser(adminA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      );
      expect(brRes.tainted).toBe(true);
      expect(brRes.postedEntriesCreated).toBe(0);
      expect(brRes.outboundSendsCreated).toBe(0);
      expect(brRes.bankTransfersCreated).toBe(0);
      for (const pid of brRes.createdProposalIds) {
        branchEntityProposals.push(pid);
        if (pack.kind === 'ar_reminder_drafts') arBranchId = pid;
        if (pack.kind === 'ap_payout_batch_draft') apBranchId = pid;
      }
    }

    expect(arDefaultId).not.toBe('');
    expect(apDefaultId).not.toBe('');
    expect(arBranchId).not.toBe('');
    expect(apBranchId).not.toBe('');

    const allOrgAProposals = [...defaultEntityProposals, ...branchEntityProposals];
    const bankRecords = [orgA.apDefault, orgA.apBranch!, orgB.apDefault];

    const bankSentinels = bankRecords.flatMap((b) => [b.accountNumber, b.accountHolder, b.bankName]);
    const last4Sentinels = bankRecords.map((b) => b.last4);
    const orgBSentinels = [
      orgB.orgId,
      orgB.defaultEntity,
      orgB.arDefaultPartyId,
      orgB.apDefault.supplierId,
      orgB.apDefault.docId,
      orgB.apDefault.paymentId,
    ];
    const branchSentinels = [
      orgA.branchEntity!,
      orgA.arBranchPartyId!,
      orgA.apBranch!.supplierId,
      orgA.apBranch!.docId,
      orgA.apBranch!.paymentId,
    ];
    const defaultSentinels = [
      orgA.defaultEntity,
      orgA.arDefaultPartyId,
      orgA.apDefault.supplierId,
      orgA.apDefault.docId,
      orgA.apDefault.paymentId,
    ];

    // 1. Inspect raw database proposal payloads, titles, and activity rows across ALL created drafts.
    const rows = (
      await adminPool.query<{
        id: string;
        legal_entity_id: string;
        kind: string;
        command: string;
        status: string;
        tainted: boolean;
        title: string;
        payload: unknown;
      }>(
        `SELECT id, legal_entity_id, kind, command, status, tainted, title, payload
         FROM ludy_kernel.proposal
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA.orgId, allOrgAProposals],
      )
    ).rows;
    expect(rows).toHaveLength(allOrgAProposals.length);

    for (const row of rows) {
      expect(row.kind).toBe(VY_LY_DRAFT_PROPOSAL_KIND);
      expect(row.command).toBe(VY_LY_DRAFT_ACK_COMMAND);
      expect(row.status).toBe('pending');
      expect(row.tainted).toBe(true);

      const parsed = zVyLyDraftAckPayload.parse(row.payload);
      expect(parsed.legalEntityId).toBe(row.legal_entity_id);
      expect(parsed.requiresHumanApproval).toBe(true);

      // Zero forbidden bank-account keys anywhere in payload tree.
      expect(collectForbiddenKeys(row.payload), `forbidden bank keys in ${row.id}`).toEqual([]);

      const rawPayload = JSON.stringify(row.payload);
      const nonIdStrings = collectNonIdStrings(row.payload).join(' ');

      for (const s of bankSentinels) {
        expect(rawPayload, `bank sentinel leak in payload ${row.id}`).not.toContain(s);
        expect(row.title, `bank sentinel leak in title ${row.id}`).not.toContain(s);
      }
      for (const l4 of last4Sentinels) {
        expect(nonIdStrings, `bank last4 leak in payload ${row.id}`).not.toContain(l4);
        expect(row.title, `bank last4 leak in title ${row.id}`).not.toContain(l4);
      }
      for (const s of orgBSentinels) {
        expect(rawPayload.toLowerCase(), `cross-org leak in payload ${row.id}`).not.toContain(
          s.toLowerCase(),
        );
        expect(row.title.toLowerCase(), `cross-org leak in title ${row.id}`).not.toContain(
          s.toLowerCase(),
        );
      }

      if (row.legal_entity_id === orgA.defaultEntity) {
        for (const s of branchSentinels) {
          expect(rawPayload.toLowerCase(), `branch leak in defaultEntity payload ${row.id}`).not.toContain(
            s.toLowerCase(),
          );
        }
      } else {
        for (const s of defaultSentinels) {
          expect(rawPayload.toLowerCase(), `defaultEntity leak in branch payload ${row.id}`).not.toContain(
            s.toLowerCase(),
          );
        }
      }
    }

    const activityRows = (
      await adminPool.query<{ subject_id: string; summary: string }>(
        `SELECT subject_id, summary FROM ludy_kernel.activity
         WHERE org_id = $1 AND subject_type = 'kernel.proposal' AND subject_id = ANY($2::uuid[])`,
        [orgA.orgId, allOrgAProposals],
      )
    ).rows;
    for (const a of activityRows) {
      for (const s of [...bankSentinels, ...orgBSentinels]) {
        expect(a.summary.toLowerCase(), `sentinel leak in activity for ${a.subject_id}`).not.toContain(
          s.toLowerCase(),
        );
      }
    }

    // 2. Non-admin surface masking for ALL created proposals in orgA (pending state).
    const assertSurfaceRedacted = async (
      actorId: string,
      proposalIds: readonly string[],
      label: string,
    ): Promise<void> => {
      const listed = await rt.query<InboxItem[]>(
        'kernel.inbox.list',
        { ids: [...proposalIds] },
        { actor: asUser(actorId), orgId: orgA.orgId },
      );
      expect(listed, `${label} inbox.list length`).toHaveLength(proposalIds.length);
      for (const item of listed) {
        expect(item.title, `${label} inbox.list title ${item.id}`).toBe(VY_LY_DRAFT_REDACTED_TITLE);
        expect(item.title, `${label} inbox.list no digits ${item.id}`).not.toMatch(/\d/);
        expect(item.total, `${label} inbox.list total`).toBeNull();
        expect(item.issueDate, `${label} inbox.list issueDate`).toBeNull();
        expect(item.confidenceReasons ?? []).not.toContain('high_value_amount');
      }

      for (const pid of proposalIds) {
        const detail = await rt.query<InboxDetail>(
          'kernel.inbox.get',
          { id: pid },
          { actor: asUser(actorId), orgId: orgA.orgId },
        );
        expect(detail.vyLyDraft, `${label} inbox.get vyLyDraft ${pid}`).toBeNull();
        expect(detail.title, `${label} inbox.get title ${pid}`).toBe(VY_LY_DRAFT_REDACTED_TITLE);
        expect(detail.title, `${label} inbox.get no digits ${pid}`).not.toMatch(/\d/);
        expect(detail.total, `${label} inbox.get total ${pid}`).toBeNull();
        expect(detail.issueDate, `${label} inbox.get issueDate ${pid}`).toBeNull();
        expect(detail.confidenceReasons ?? []).not.toContain('high_value_amount');
        const detailJson = JSON.stringify(detail);
        for (const s of bankSentinels) {
          expect(detailJson).not.toContain(s);
        }
      }

      const profile = await rt.query<AgentProfile>(
        'kernel.agent.profile.get',
        { coworkerKey: 'finance' },
        { actor: asUser(actorId), orgId: orgA.orgId },
      );
      const proposalIdSet = new Set(proposalIds);
      // agent-profile caps pendingProposals at 20 and activity at 30, so verify every visible
      // Vy -> Ly draft (and confirm non-vacuous coverage) without failing on the page cap.
      const vyLyPending = profile.pendingProposals.filter(
        (r) => r.kind === VY_LY_DRAFT_PROPOSAL_KIND || proposalIdSet.has(r.id),
      );
      expect(vyLyPending.length, `${label} profile.pendingProposals non-empty`).toBeGreaterThan(0);
      for (const pendingMatch of vyLyPending) {
        expect(pendingMatch.title, `${label} profile.pendingProposals ${pendingMatch.id}`).toBe(
          VY_LY_DRAFT_REDACTED_TITLE,
        );
      }
      const vyLyActivity = profile.activity.filter(
        (r) => r.subjectType === 'proposal' && proposalIdSet.has(r.subjectId),
      );
      for (const act of vyLyActivity) {
        expect(act.summary, `${label} profile.activity ${act.subjectId}`).toBe(
          VY_LY_DRAFT_REDACTED_TITLE,
        );
      }

      const outputs = await rt.query<VyOutputsListResult>(
        'kernel.vy.outputs.list',
        { kind: 'proposal_draft', limit: 100 },
        { actor: asUser(actorId), orgId: orgA.orgId },
      );
      for (const pid of proposalIds) {
        const match = outputs.items.find((r) => r.proposalId === pid);
        expect(match, `${label} vy.outputs.list ${pid}`).toBeDefined();
        expect(match!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
      }

      const activity = await rt.query<VyActivityListResult>(
        'kernel.vy.activity.list',
        { limit: 100 },
        { actor: asUser(actorId), orgId: orgA.orgId },
      );
      for (const pid of proposalIds) {
        const match = activity.items.find((r) => r.proposalId === pid);
        expect(match, `${label} vy.activity.list ${pid}`).toBeDefined();
        expect(match!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
        expect(match!.title).not.toMatch(/\d/);
        expect(match!.amount ?? null).toBeNull();
        expect(match!.dueAt ?? null).toBeNull();
      }
    };

    await assertSurfaceRedacted(memberA, allOrgAProposals, 'memberA');
    await assertSurfaceRedacted(viewerA, allOrgAProposals, 'viewerA');

    // Entity-scoped chief accountant (member role on branchEntity): sees branch drafts redacted,
    // and sees zero defaultEntity drafts.
    await assertSurfaceRedacted(accountantA, branchEntityProposals, 'accountantA-branch');
    const defaultEntityProposalSet = new Set(defaultEntityProposals);
    const acctHiddenList = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { ids: defaultEntityProposals },
      { actor: asUser(accountantA), orgId: orgA.orgId },
    );
    expect(acctHiddenList).toEqual([]);
    const acctProfile = await rt.query<AgentProfile>(
      'kernel.agent.profile.get',
      { coworkerKey: 'finance' },
      { actor: asUser(accountantA), orgId: orgA.orgId },
    );
    expect(acctProfile.pendingProposals.some((r) => defaultEntityProposalSet.has(r.id))).toBe(false);
    const acctActivity = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { limit: 100 },
      { actor: asUser(accountantA), orgId: orgA.orgId },
    );
    expect(
      acctActivity.items.some((r) => r.proposalId !== null && r.proposalId !== undefined && defaultEntityProposalSet.has(r.proposalId)),
    ).toBe(false);
    const acctOutputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { kind: 'proposal_draft', limit: 100 },
      { actor: asUser(accountantA), orgId: orgA.orgId },
    );
    expect(
      acctOutputs.items.some((r) => r.proposalId !== null && defaultEntityProposalSet.has(r.proposalId)),
    ).toBe(false);
    await expectRejected(
      rt.query<InboxDetail>(
        'kernel.inbox.get',
        { id: arDefaultId },
        { actor: asUser(accountantA), orgId: orgA.orgId },
      ),
      'accountantA blocked from defaultEntity inbox.get',
    );

    // Owner/admin still see unredacted titles and structured preview, yet zero raw bank secrets.
    for (const privId of [orgA.owner, adminA]) {
      for (const pid of [arDefaultId, apDefaultId, arBranchId, apBranchId]) {
        const detail = await rt.query<InboxDetail>(
          'kernel.inbox.get',
          { id: pid },
          { actor: asUser(privId), orgId: orgA.orgId },
        );
        expect(detail.vyLyDraft).not.toBeNull();
        expect(detail.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);
        const detailJson = JSON.stringify(detail);
        for (const s of bankSentinels) {
          expect(detailJson).not.toContain(s);
        }
      }
    }

    // 3. Approve arDefaultId and verify decided proposal stays redacted on activity, task, notification.
    await rt.execute(
      'kernel.proposal.approve',
      { id: arDefaultId, revision: 1 },
      { actor: asMfa(adminA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    for (const nonAdminId of [memberA, viewerA]) {
      const activity = await rt.query<VyActivityListResult>(
        'kernel.vy.activity.list',
        { limit: 100 },
        { actor: asUser(nonAdminId), orgId: orgA.orgId },
      );
      const decided = activity.items.find((r) => r.proposalId === arDefaultId);
      expect(decided).toBeDefined();
      expect(decided!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
      expect(decided!.title).not.toMatch(/\d/);
    }

    const linkedTask = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Review redacted Vy->Ly draft', assigneePositionId: null, proposalId: arDefaultId },
      { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const branchTask = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Review branch Vy->Ly draft', assigneePositionId: null, proposalId: arBranchId },
      { actor: asUser(accountantA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    for (const nonAdminId of [memberA, viewerA]) {
      const taskView = await rt.query<{ proposal: { id: string; title: string } | null }>(
        'kernel.task.get',
        { id: linkedTask.taskId },
        { actor: asUser(nonAdminId), orgId: orgA.orgId },
      );
      expect(taskView.proposal?.id).toBe(arDefaultId);
      expect(taskView.proposal?.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    }
    const acctTaskView = await rt.query<{ proposal: { id: string; title: string } | null }>(
      'kernel.task.get',
      { id: branchTask.taskId },
      { actor: asUser(accountantA), orgId: orgA.orgId },
    );
    expect(acctTaskView.proposal?.id).toBe(arBranchId);
    expect(acctTaskView.proposal?.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    const ownerTaskView = await rt.query<{ proposal: { id: string; title: string } | null }>(
      'kernel.task.get',
      { id: linkedTask.taskId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(ownerTaskView.proposal?.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);

    const notifId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.notification (org_id, id, user_id, kind, dedupe_key, subject_type, subject_id, legal_entity_id, detail)
       VALUES ($1, $2, $3, 'kernel.approval_waiting', $4, 'kernel.proposal', $5, $6, '{}'::jsonb)`,
      [orgA.orgId, notifId, memberA, `vyly-conf-${notifId}`, arDefaultId, orgA.defaultEntity],
    );
    const notifs = await rt.query<{ items: Array<{ id: string; detail: Record<string, string> }> }>(
      'kernel.notification.list',
      {},
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    const notifRow = notifs.items.find((r) => r.id === notifId);
    expect(notifRow).toBeDefined();
    expect(notifRow!.detail.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);

    // 4. kernel.vy.routine.run.proposals redacts title, total, currency, and issueDate for non-admins.
    const routineId = randomUUID();
    const runId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.vy_routine (org_id, id, owner_user_id, name, instruction, schedule_kind, status, created_by)
       VALUES ($1, $2, $3, 'VyLy conf routine', 'Check summary', 'manual', 'active', $3)`,
      [orgA.orgId, routineId, memberA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, private_read, status)
       VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', false, 'completed')`,
      [orgA.orgId, runId, routineId, memberA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, routine_run_id, proposal_id, coworker_key)
       VALUES ($1, $2, $3, 'finance')`,
      [orgA.orgId, runId, apDefaultId],
    );
    const routineMember = await rt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(memberA), orgId: orgA.orgId },
    );
    const memberProp = [
      ...routineMember.batchEligibleItems,
      ...routineMember.singleReviewItems,
      ...routineMember.decidedItems,
    ].find((r) => r.id === apDefaultId);
    expect(memberProp).toBeDefined();
    expect(memberProp!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(memberProp!.total).toBeNull();
    expect(memberProp!.currency).toBeNull();
    expect(memberProp!.issueDate).toBeNull();

    const routineAdmin = await rt.query<VyRoutineRunProposalsResult>(
      'kernel.vy.routine.run.proposals',
      { runId },
      { actor: asUser(adminA), orgId: orgA.orgId },
    );
    const adminProp = [
      ...routineAdmin.batchEligibleItems,
      ...routineAdmin.singleReviewItems,
      ...routineAdmin.decidedItems,
    ].find((r) => r.id === apDefaultId);
    expect(adminProp).toBeDefined();
    expect(adminProp!.title).not.toBe(VY_LY_DRAFT_REDACTED_TITLE);
    expect(adminProp!.total).toBe('2000000');
    expect(adminProp!.currency).toBe('VND');
    expect(adminProp!.issueDate).toBe(AR_AP_AS_OF);

    // 5. finance.risk_control.summary redacts aged pending Vy -> Ly draft titles for non-admins.
    await adminPool.query(
      `UPDATE ludy_kernel.proposal SET created_at = now() - interval '30 days' WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, apDefaultId],
    );
    for (const nonAdminId of [memberA, viewerA]) {
      const risk = await rt.query<FinanceRiskControlSummary>(
        'finance.risk_control.summary',
        { legalEntityId: orgA.defaultEntity, month: '2026-10' },
        { actor: asUser(nonAdminId), orgId: orgA.orgId },
      );
      const stale = risk.stalePendingProposals.find((r) => r.proposalId === apDefaultId);
      expect(stale).toBeDefined();
      expect(stale!.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);
    }
    const adminRisk = await rt.query<FinanceRiskControlSummary>(
      'finance.risk_control.summary',
      { legalEntityId: orgA.defaultEntity, month: '2026-10' },
      { actor: asUser(adminA), orgId: orgA.orgId },
    );
    expect(adminRisk.stalePendingProposals.find((r) => r.proposalId === apDefaultId)?.title).not.toBe(
      VY_LY_DRAFT_REDACTED_TITLE,
    );

    // 6. Cross-org read isolation: ownerB sees zero orgA proposals or tasks.
    const orgBInbox = await rt.query<InboxItem[]>(
      'kernel.inbox.list',
      { ids: allOrgAProposals },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBInbox).toEqual([]);
    await expectRejected(
      rt.query<InboxDetail>(
        'kernel.inbox.get',
        { id: apDefaultId },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
      'ownerB blocked from orgA inbox.get',
    );
    await expectRejected(
      rt.query(
        'kernel.task.get',
        { id: linkedTask.taskId },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
      'ownerB blocked from orgA task.get',
    );
    const orgBActivity = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { limit: 100 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBActivity.items.some((r) => r.proposalId && allOrgAProposals.includes(r.proposalId))).toBe(false);
    const orgBOutputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { kind: 'proposal_draft', limit: 100 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBOutputs.items.some((r) => r.proposalId && allOrgAProposals.includes(r.proposalId))).toBe(false);
  });

  it('isolates idempotencyKey replays and dispatch_lookup across entities, users, and orgs', async () => {
    const sharedKey = `inv14552-idem-${randomUUID().slice(0, 12)}`;
    const baseDefaultReq: VyLyDispatchInput = {
      kind: 'ar_reminder_drafts',
      legalEntityId: orgA.defaultEntity,
      stage: 'overdue',
      asOfDate: AR_AP_AS_OF,
      maxCustomers: 10,
      candidates: [{ partyId: orgA.arDefaultPartyId, expectedTotal: '1500000' }],
      idempotencyKey: sharedKey,
      taintedAiInput: true,
    };

    // 1. ownerA creates draft on orgA defaultEntity.
    const defaultRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      baseDefaultReq,
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: sharedKey },
    );
    expect(defaultRes.status).toBe('prepared');
    expect(defaultRes.legalEntityId).toBe(orgA.defaultEntity);
    expect(defaultRes.createdProposalIds).toHaveLength(1);
    const defaultProposalId = defaultRes.createdProposalIds[0]!;

    // Exact dispatch_lookup succeeds for ownerA on defaultEntity.
    const ownerLookup = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: sharedKey, legalEntityId: orgA.defaultEntity, expectedRequest: baseDefaultReq },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(ownerLookup?.createdProposalIds).toEqual([defaultProposalId]);

    // 2. Cross-entity lookup isolation: same user, same key, different legalEntityId returns null.
    const crossEntityLookup = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: sharedKey, legalEntityId: orgA.branchEntity! },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(crossEntityLookup).toBeNull();

    // Tampered expectedRequest fails HMAC verification and returns null.
    const tamperedRequests: readonly VyLyDispatchInput[] = [
      { ...baseDefaultReq, legalEntityId: orgA.branchEntity! },
      { ...baseDefaultReq, stage: 'due' },
      { ...baseDefaultReq, maxCustomers: 5 },
      { ...baseDefaultReq, taintedAiInput: false },
      { ...baseDefaultReq, candidates: [{ partyId: orgA.arDefaultPartyId, expectedTotal: '1500001' }] },
    ];
    for (const expectedRequest of tamperedRequests) {
      const got = await rt.query<VyLyDispatchResult | null>(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        { idempotencyKey: sharedKey, legalEntityId: orgA.defaultEntity, expectedRequest },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      );
      expect(got).toBeNull();
    }

    // 3. Cross-entity dispatch isolation: same user, same dispatchKey on branchEntity creates a
    //    distinct branch-scoped proposal (never reuses defaultEntity's proposal).
    const branchRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: orgA.branchEntity!,
        stage: 'overdue',
        asOfDate: AR_AP_AS_OF,
        maxCustomers: 10,
        candidates: [{ partyId: orgA.arBranchPartyId!, expectedTotal: '1750000' }],
        idempotencyKey: sharedKey,
        taintedAiInput: true,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(branchRes.status).toBe('prepared');
    expect(branchRes.legalEntityId).toBe(orgA.branchEntity);
    expect(branchRes.createdProposalIds).toHaveLength(1);
    expect(branchRes.createdProposalIds[0]).not.toBe(defaultProposalId);

    // 4. Cross-user dispatch_lookup isolation: adminA cannot read ownerA's cached idempotency response.
    const adminLookup = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: sharedKey, legalEntityId: orgA.defaultEntity, expectedRequest: baseDefaultReq },
      { actor: asUser(adminA), orgId: orgA.orgId },
    );
    expect(adminLookup).toBeNull();

    // Non-preparers are denied dispatch_lookup completely.
    for (const deniedId of [memberA, viewerA, accountantA]) {
      await expectDomainError(
        rt.query(
          VY_LY_DISPATCH_LOOKUP_QUERY,
          { idempotencyKey: sharedKey, legalEntityId: orgA.defaultEntity },
          { actor: asUser(deniedId), orgId: orgA.orgId },
        ),
        403,
        'FORBIDDEN',
        `dispatch_lookup denied for non-preparer ${deniedId}`,
      );
    }

    // Cross-user conflicting dispatch on the same (entity, draftType, key) fails closed with 409.
    await expectDomainError(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          ...baseDefaultReq,
          stage: 'due',
        },
        { actor: asUser(adminA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      409,
      'IDEMPOTENCY_CONFLICT',
      'cross-user conflicting idempotencyKey on defaultEntity',
    );

    // Cross-user identical dispatch on the same (entity, draftType, key) reuses without duplicating.
    const adminReuse = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      baseDefaultReq,
      { actor: asUser(adminA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(adminReuse.status).toBe('reused');
    expect(adminReuse.reusedProposalIds).toEqual([defaultProposalId]);
    expect(adminReuse.createdProposalIds).toEqual([]);

    // 5. Cross-org lookup and dispatch isolation with the exact same idempotencyKey.
    const orgBLookup = await rt.query<VyLyDispatchResult | null>(
      VY_LY_DISPATCH_LOOKUP_QUERY,
      { idempotencyKey: sharedKey, legalEntityId: orgB.defaultEntity },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBLookup).toBeNull();

    await expectDomainError(
      rt.query(
        VY_LY_DISPATCH_LOOKUP_QUERY,
        { idempotencyKey: sharedKey, legalEntityId: orgA.defaultEntity },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
      403,
      'LEGAL_ENTITY_NOT_ALLOWED',
      'cross-org dispatch_lookup into orgA entity',
    );

    const orgBRes = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'ar_reminder_drafts',
        legalEntityId: orgB.defaultEntity,
        stage: 'overdue',
        asOfDate: AR_AP_AS_OF,
        maxCustomers: 10,
        candidates: [{ partyId: orgB.arDefaultPartyId, expectedTotal: '1900000' }],
        idempotencyKey: sharedKey,
        taintedAiInput: true,
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: sharedKey },
    );
    expect(orgBRes.status).toBe('prepared');
    expect(orgBRes.legalEntityId).toBe(orgB.defaultEntity);
    expect(orgBRes.createdProposalIds).toHaveLength(1);
    expect(orgBRes.createdProposalIds[0]).not.toBe(defaultProposalId);
    expect(orgBRes.createdProposalIds[0]).not.toBe(branchRes.createdProposalIds[0]);
  });
});
