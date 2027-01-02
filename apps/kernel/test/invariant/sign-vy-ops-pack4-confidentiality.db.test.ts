// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 55-3 Pack #4
// obligations_and_milestones_pack (#14167, #14502):
//   - Owner/admin gated non-confidential aggregates across pending AI obligation proposals
//     (status = 'proposed' and confirmed rows carrying a pending proposal_json re-proposal)
//     and confirmed pending milestones (obligations_json).
//   - Decimal string precision via decimal.js (0.10 + 0.20 = 0.3, 250.20 + 500.25 = 750.45),
//     proposal currency override when proposal.contractValue is set, far-future milestones
//     excluded from envelopesWithDueMilestonesCount and dueMilestoneContractTotal, and
//     horizonDays = 7 vs 30 filtering.
//   - Strictly excludes hr_contract, meeting_minutes (retained_org_visible false or true,
//     even when ownerA/adminA are in retained_reader_ids), non-completed envelopes,
//     superseded rows, dismissed rows, and cross-org rows.
//   - Confidential-only org emits zero counts, zero day buckets, empty totalsByCurrency,
//     and truncated = false (no side-channel leak).
//   - Bidirectional cross-org isolation between Org A and Org B.
//   - Zero secret/PII/UUID leaks: envelope titles, counterparty names, tax codes, clause
//     quote excerpts, milestone titles, file/envelope/grant/org/actor UUIDs.
//   - RBAC fail-closed on both readiness and dispatch for cross-org caller (403 NOT_A_MEMBER),
//     member, viewer, branch-scoped member, company MCP, member MCP, member_vy agent,
//     cross-admin / cross-org expectedOwnerUserId (403 FORBIDDEN), and null
//     expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates strictly one generic zero-leak review task
//     idempotently with zero signing tokens minted and zero obligation row mutations.
//   - Disabled sign app fails closed with MODULE_OFF (404) on both readiness and dispatch.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SIGN_VY_OPS_DISPATCH_COMMAND,
  SIGN_VY_OPS_READINESS_QUERY,
  type SignVyOpsDispatchResult,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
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

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

function randomSha256(fill = 'a'): string {
  return randomUUID().replaceAll('-', '').padEnd(64, fill).slice(0, 64);
}

suite('sign.vy_ops Pack #4 obligations_and_milestones_pack RBAC, confidentiality & zero-leak invariants (#14502)', () => {
  const dbName = `ludy_inv_sign_pack4_14502_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let ids: DbIdentifiers;
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let branchMemberA = '';
  let ownerB = '';
  let ownerC = '';
  let orgA = '';
  let orgB = '';
  let orgC = '';
  let companyGrantA = '';
  let memberGrantA = '';

  const secretTokens: string[] = [];
  const orgBOnlySecrets: string[] = [];

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy MCP', scopes: ['ludy.read'], kind: 'company' },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Member MCP', scopes: ['ludy.read'], kind: 'member' },
  });

  async function seedPdfFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
    const sha256 = randomSha256('a');
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('kernel')}.file (
         org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
       ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
       RETURNING id`,
      [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
    );
    return { id: res.rows[0]!.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, now() - interval '24 hours', $14, $15
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        isMinutes ? randomUUID() : null,
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? randomSha256('c') : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        isCompleted ? new Date(Date.now() - 2 * 3_600_000) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedVnDateOffset(offsetDays: number): Promise<string> {
    const res = await adminPool!.query<{ d: string }>(
      `SELECT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $1::int)::text AS d`,
      [offsetDays],
    );
    return res.rows[0]!.d;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${pg.escapeIdentifier(dbName)}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-pack4-app-pw', ludy_worker: 'inv-pack4-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack4-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack4-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 });
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'owner-a@inv-pack4.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'admin-a@inv-pack4.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'member-a@inv-pack4.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack4.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'branch-a@inv-pack4.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'owner-b@inv-pack4.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack4-14502',
      subject: randomUUID(),
      email: 'owner-c@inv-pack4.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack4 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack4 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack4 Org C'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('kernel')}.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'DN Branch', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
      [orgA, adminA, memberA, viewerA, branchMemberA],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, branchMemberA, branchEntityA, ownerA],
    );

    await adminPool.query(
      `UPDATE ${ids.schema('kernel')}.tenant
       SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'meetings']::text[])),
           mcp_member_grants = true
       WHERE org_id = ANY($1::uuid[])`,
      [[orgA, orgB, orgC]],
    );

    companyGrantA = randomUUID();
    memberGrantA = randomUUID();
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgA, companyGrantA, ownerA, `client-${companyGrantA}`, `oauth-${companyGrantA}`],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [orgA, memberGrantA, ownerA, `client-${memberGrantA}`, `oauth-${memberGrantA}`],
    );

    const fileA = await seedPdfFile(orgA, ownerA, 'inv-std-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'inv-hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'inv-min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'inv-std-b');
    const fileHrC = await seedPdfFile(orgC, ownerC, 'inv-hr-c');
    const fileMinC = await seedPdfFile(orgC, ownerC, 'inv-min-c');

    const dMinus4 = await seedVnDateOffset(-4);
    const dPlus3 = await seedVnDateOffset(3);
    const dPlus10 = await seedVnDateOffset(10);
    const dPlus20 = await seedVnDateOffset(20);
    const dPlus45 = await seedVnDateOffset(45);
    const dPlus120 = await seedVnDateOffset(120);

    // 1. Non-confidential proposed obligation in Org A (VND 12000000.50, 2 proposed milestones).
    const propEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-PROPOSED-TITLE-14502',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        propEnvId,
        JSON.stringify({
          counterpartyName: 'INV-PROP-PARTY-14502',
          counterpartyTaxCode: '0312345678',
          contractValue: '12000000.50',
          currency: 'VND',
          citations: [{ field: 'contractValue', pageNumber: 1, quoteExcerpt: 'INV-CLAUSE-ALPHA-14502' }],
          obligations: [
            { id: 'ai-1', title: 'INV-PROP-M1-14502', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-CLAUSE-ALPHA-14502' },
            { id: 'ai-2', title: 'INV-PROP-M2-14502', dueDate: null, pageNumber: 2, quoteExcerpt: 'INV-CLAUSE-ALPHA-14502' },
          ],
        }),
        ownerA,
      ],
    );

    // 2. Non-confidential confirmed obligation carrying a pending re-proposal in Org A:
    //    confirmed contract_value = USD 250.20 with 1 pending milestone (dPlus3),
    //    proposal_json contractValue = USD 0.10 with 1 proposed milestone (dPlus10).
    const repropEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-REPROPOSAL-TITLE-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, proposal_json, prompt_version, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-REPROP-PARTY-14502', 250.20, 'USD', $3::jsonb, $4::jsonb, 'v1', $5, now(), $5)`,
      [
        orgA,
        repropEnvId,
        JSON.stringify([
          { id: 'rp-m1', title: 'INV-REPROP-M1-14502', dueDate: dPlus3, status: 'pending' },
        ]),
        JSON.stringify({
          counterpartyName: 'INV-REPROP-AI-PARTY-14502',
          contractValue: '0.10',
          currency: 'USD',
          obligations: [
            { id: 'rp-ai-1', title: 'INV-REPROP-AI-M1-14502', dueDate: dPlus10, pageNumber: 1, quoteExcerpt: 'INV-REPROP-CLAUSE-14502' },
          ],
        }),
        ownerA,
      ],
    );

    // 3. Non-confidential proposed obligation testing decimal.js 0.10 + 0.20 = 0.3 and proposal currency override
    //    (row currency GBP / 9999 must be ignored in favor of proposal USD / 0.20).
    const propUsdEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-PROP-USD-OVERRIDE-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', 9999.00, 'GBP', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        propUsdEnvId,
        JSON.stringify({
          counterpartyName: 'INV-PROP-USD-PARTY-14502',
          contractValue: '0.20',
          currency: 'USD',
          obligations: [],
        }),
        ownerA,
      ],
    );

    // 4. Non-confidential confirmed obligation with pending milestones across all day buckets (USD 500.25).
    const confEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-CONFIRMED-TITLE-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-CONF-PARTY-14502', 500.25, 'USD', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        confEnvId,
        JSON.stringify([
          { id: 'm1', title: 'INV-MILESTONE-TEXT-1', dueDate: dMinus4, status: 'pending' },
          { id: 'm2', title: 'INV-MILESTONE-TEXT-2', dueDate: dPlus3, status: 'pending' },
          { id: 'm3', title: 'INV-MILESTONE-TEXT-3', dueDate: dPlus10, status: 'pending' },
          { id: 'm4', title: 'INV-MILESTONE-TEXT-4', dueDate: dPlus20, status: 'pending' },
          { id: 'm5', title: 'INV-MILESTONE-TEXT-5', dueDate: dPlus45, status: 'pending' },
          { id: 'm6', title: 'INV-MILESTONE-TEXT-6', dueDate: dPlus120, status: 'pending' },
          { id: 'm7', title: 'INV-MILESTONE-TEXT-7', dueDate: null, status: 'pending' },
          { id: 'm8', title: 'INV-MILESTONE-DONE', dueDate: dMinus4, status: 'completed' },
        ]),
        ownerA,
      ],
    );

    // 5. Non-confidential confirmed obligation with ONLY a far-future milestone (dPlus120, EUR 7777):
    //    must increment dayBuckets.d91_plus, NOT envelopesWithDueMilestonesCount or totalsByCurrency.
    const farFutureEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-FAR-FUTURE-TITLE-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-FAR-FUTURE-PARTY-14502', 7777.00, 'EUR', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        farFutureEnvId,
        JSON.stringify([{ id: 'f1', title: 'INV-FAR-FUTURE-M1', dueDate: dPlus120, status: 'pending' }]),
        ownerA,
      ],
    );

    // 6. Confidential hr_contract proposed + confirmed overdue rows in Org A (MUST be excluded).
    const hrPropEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-HR-PROP-OBL-14502',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, obligations_json, created_by
       ) VALUES ($1, $2, 'proposed', 999999, 'VND', $3::jsonb, '[]'::jsonb, $4)`,
      [
        orgA,
        hrPropEnvId,
        JSON.stringify({
          counterpartyName: 'INV-HR-SALARY-999999',
          contractValue: '999999',
          currency: 'VND',
          obligations: [{ id: 'h1', title: 'INV-HR-ITEM-1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-HR-SALARY-999999' }],
        }),
        ownerA,
      ],
    );
    const hrConfEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-HR-CONF-OBL-14502',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-HR-EMP-9999991', 9999991, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        hrConfEnvId,
        JSON.stringify([{ id: 'hc1', title: 'INV-HR-CONF-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
      ],
    );

    // 7. Confidential meeting_minutes in Org A (retained_org_visible false AND true, even with ownerA/adminA
    //    listed in retained_reader_ids) MUST be excluded.
    const minHiddenEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-MINUTES-HIDDEN-OBL-14502',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-BOARD-HIDDEN-777777', 777777, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        minHiddenEnvId,
        JSON.stringify([{ id: 'mn-h1', title: 'INV-MIN-HIDDEN-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
      ],
    );
    const minVisiblePropEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-MINUTES-VIS-PROP-14502',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, obligations_json, created_by
       ) VALUES ($1, $2, 'proposed', 777778, 'VND', $3::jsonb, '[]'::jsonb, $4)`,
      [
        orgA,
        minVisiblePropEnvId,
        JSON.stringify({
          counterpartyName: 'INV-BOARD-VIS-PROP-777778',
          contractValue: '777778',
          currency: 'VND',
          obligations: [{ id: 'mn-vp1', title: 'INV-MIN-VP-M1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-MIN-QUOTE-777778' }],
        }),
        ownerA,
      ],
    );
    const minVisibleConfEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-MINUTES-VIS-CONF-14502',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-BOARD-VIS-CONF-777779', 777779, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgA,
        minVisibleConfEnvId,
        JSON.stringify([{ id: 'mn-vc1', title: 'INV-MIN-VC-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
      ],
    );

    // 8. Non-completed envelope in Org A (MUST be excluded).
    const sentEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SENT-NOT-COMPLETED-14502',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        sentEnvId,
        JSON.stringify({
          contractValue: '666666',
          currency: 'VND',
          obligations: [{ id: 's1', title: 'INV-SENT-M1', pageNumber: 1, quoteExcerpt: 'INV-SENT-QUOTE-666666' }],
        }),
        ownerA,
      ],
    );

    // 9. Superseded obligation row on a completed envelope in Org A (MUST be excluded).
    const supersededEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SUPERSEDED-OBL-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, superseded_by_envelope_id, superseded_at, created_by
       ) VALUES ($1, $2, 'confirmed', 555555, 'VND', $3::jsonb, $4, now(), $5, now(), $4)`,
      [
        orgA,
        supersededEnvId,
        JSON.stringify([{ id: 'sup1', title: 'INV-SUPERSEDED-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerA,
        confEnvId,
      ],
    );

    // 10. Dismissed obligation proposal in Org A (MUST be excluded).
    const dismissedEnvId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-DISMISSED-OBL-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'dismissed', $3::jsonb, 'v1', $4)`,
      [
        orgA,
        dismissedEnvId,
        JSON.stringify({
          contractValue: '444444',
          currency: 'VND',
          obligations: [{ id: 'd1', title: 'INV-DISMISSED-M1', pageNumber: 1, quoteExcerpt: 'INV-DISMISSED-QUOTE-444444' }],
        }),
        ownerA,
      ],
    );

    // 11. Org B isolated non-confidential dataset (JPY 888888.25 proposed + VND 2500000 overdue confirmed).
    const orgBPropEnvId = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'INV-ORGB-PROP-OBL-14502',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileB,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, proposal_json, prompt_version, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, 'v1', $4)`,
      [
        orgB,
        orgBPropEnvId,
        JSON.stringify({
          counterpartyName: 'INV-ORGB-PARTY-14502',
          contractValue: '888888.25',
          currency: 'JPY',
          obligations: [{ id: 'b1', title: 'INV-ORGB-M1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-ORGB-QUOTE-14502' }],
        }),
        ownerB,
      ],
    );
    const orgBConfEnvId = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'INV-ORGB-CONF-OBL-14502',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-ORGB-VENDOR-14502', 2500000, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgB,
        orgBConfEnvId,
        JSON.stringify([{ id: 'bc1', title: 'INV-ORGB-CONF-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerB,
      ],
    );

    // 12. Org C confidential-only dataset (hr_contract proposed + confirmed, meeting_minutes hidden + visible).
    //     Seed 501 hr_contract rows per query (proposed + confirmed pending) so any SQL filter regression
    //     trips OBLIGATIONS_SCAN_LIMIT (500) and leaks via truncated = true even if JS filtering remains.
    await adminPool.query(
      `WITH inserted_envs AS (
         INSERT INTO ${ids.schema('sign')}.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
           sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
         )
         SELECT
           $1, 'INV-ORGC-HR-PROP-BULK-' || g, 'completed', 'sequential', 'hr_contract', NULL, $2,
           $3, $4, $5, 'passed', 'sealed',
           pg_catalog.md5(g::text) || pg_catalog.md5((g + 1000)::text),
           NULL, NULL, now() - interval '24 hours', now() - interval '2 hours', $6
         FROM pg_catalog.generate_series(1, 501) AS g
         RETURNING org_id, id
       )
       INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, obligations_json, created_by
       )
       SELECT
         org_id, id, 'proposed', 3333331, 'VND', $7::jsonb, '[]'::jsonb, $6
       FROM inserted_envs`,
      [
        orgC,
        fileHrC.id,
        fileHrC.storageKey,
        fileHrC.generation,
        fileHrC.sha256,
        ownerC,
        JSON.stringify({
          counterpartyName: 'INV-ORGC-HR-PARTY',
          contractValue: '3333331',
          currency: 'VND',
          obligations: [{ id: 'chp1', title: 'INV-ORGC-HR-M1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-ORGC-HR-QUOTE' }],
        }),
      ],
    );
    await adminPool.query(
      `WITH inserted_envs AS (
         INSERT INTO ${ids.schema('sign')}.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
           sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
         )
         SELECT
           $1, 'INV-ORGC-HR-CONF-BULK-' || g, 'completed', 'sequential', 'hr_contract', NULL, $2,
           $3, $4, $5, 'passed', 'sealed',
           pg_catalog.md5((g + 2000)::text) || pg_catalog.md5((g + 3000)::text),
           NULL, NULL, now() - interval '24 hours', now() - interval '2 hours', $6
         FROM pg_catalog.generate_series(1, 501) AS g
         RETURNING org_id, id
       )
       INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       )
       SELECT
         org_id, id, 'confirmed', 'INV-ORGC-EMP', 3333332, 'VND', $7::jsonb, $6, now(), $6
       FROM inserted_envs`,
      [
        orgC,
        fileHrC.id,
        fileHrC.storageKey,
        fileHrC.generation,
        fileHrC.sha256,
        ownerC,
        JSON.stringify([{ id: 'chc1', title: 'INV-ORGC-CONF-M1', dueDate: dMinus4, status: 'pending' }]),
      ],
    );
    const orgCMinHiddenEnvId = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-MIN-HIDDEN-14502',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, contract_value, currency,
         obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', 'INV-ORGC-BOARD-HIDDEN', 3333333, 'VND', $3::jsonb, $4, now(), $4)`,
      [
        orgC,
        orgCMinHiddenEnvId,
        JSON.stringify([{ id: 'cmh1', title: 'INV-ORGC-MIN-H-M1', dueDate: dMinus4, status: 'pending' }]),
        ownerC,
      ],
    );
    const orgCMinVisibleEnvId = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-MIN-VISIBLE-14502',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, contract_value, currency, proposal_json, obligations_json, created_by
       ) VALUES ($1, $2, 'proposed', 3333334, 'VND', $3::jsonb, '[]'::jsonb, $4)`,
      [
        orgC,
        orgCMinVisibleEnvId,
        JSON.stringify({
          counterpartyName: 'INV-ORGC-BOARD-VISIBLE',
          contractValue: '3333334',
          currency: 'VND',
          obligations: [{ id: 'cmv1', title: 'INV-ORGC-MIN-V-M1', dueDate: dPlus3, pageNumber: 1, quoteExcerpt: 'INV-ORGC-MIN-V-QUOTE' }],
        }),
        ownerC,
      ],
    );

    secretTokens.push(
      fileA.id,
      fileHrA.id,
      fileMinA.id,
      fileB.id,
      fileHrC.id,
      fileMinC.id,
      propEnvId,
      repropEnvId,
      propUsdEnvId,
      confEnvId,
      farFutureEnvId,
      hrPropEnvId,
      hrConfEnvId,
      minHiddenEnvId,
      minVisiblePropEnvId,
      minVisibleConfEnvId,
      sentEnvId,
      supersededEnvId,
      dismissedEnvId,
      orgBPropEnvId,
      orgBConfEnvId,
      orgCMinHiddenEnvId,
      orgCMinVisibleEnvId,
      branchEntityA,
      companyGrantA,
      memberGrantA,
      'INV-PROPOSED-TITLE-14502',
      'INV-REPROPOSAL-TITLE-14502',
      'INV-PROP-USD-OVERRIDE-14502',
      'INV-CONFIRMED-TITLE-14502',
      'INV-FAR-FUTURE-TITLE-14502',
      'INV-HR-PROP-OBL-14502',
      'INV-HR-CONF-OBL-14502',
      'INV-MINUTES-HIDDEN-OBL-14502',
      'INV-MINUTES-VIS-PROP-14502',
      'INV-MINUTES-VIS-CONF-14502',
      'INV-SENT-NOT-COMPLETED-14502',
      'INV-SUPERSEDED-OBL-14502',
      'INV-DISMISSED-OBL-14502',
      'INV-ORGB-PROP-OBL-14502',
      'INV-ORGB-CONF-OBL-14502',
      'INV-ORGC-HR-PROP-BULK-',
      'INV-ORGC-HR-CONF-BULK-',
      'INV-ORGC-MIN-HIDDEN-14502',
      'INV-ORGC-MIN-VISIBLE-14502',
      'INV-PROP-PARTY-14502',
      'INV-REPROP-PARTY-14502',
      'INV-REPROP-AI-PARTY-14502',
      'INV-PROP-USD-PARTY-14502',
      'INV-CONF-PARTY-14502',
      'INV-FAR-FUTURE-PARTY-14502',
      'INV-HR-SALARY-999999',
      'INV-HR-EMP-9999991',
      'INV-BOARD-HIDDEN-777777',
      'INV-BOARD-VIS-PROP-777778',
      'INV-BOARD-VIS-CONF-777779',
      'INV-ORGB-PARTY-14502',
      'INV-ORGB-VENDOR-14502',
      'INV-ORGC-HR-PARTY',
      'INV-ORGC-EMP',
      'INV-ORGC-BOARD-HIDDEN',
      'INV-ORGC-BOARD-VISIBLE',
      'INV-CLAUSE-ALPHA-14502',
      'INV-REPROP-CLAUSE-14502',
      'INV-MIN-QUOTE-777778',
      'INV-SENT-QUOTE-666666',
      'INV-DISMISSED-QUOTE-444444',
      'INV-ORGB-QUOTE-14502',
      'INV-ORGC-HR-QUOTE',
      'INV-ORGC-MIN-V-QUOTE',
      'INV-PROP-M1-14502',
      'INV-PROP-M2-14502',
      'INV-REPROP-M1-14502',
      'INV-REPROP-AI-M1-14502',
      'INV-MILESTONE-TEXT-1',
      'INV-MILESTONE-TEXT-2',
      'INV-MILESTONE-TEXT-3',
      'INV-MILESTONE-TEXT-4',
      'INV-MILESTONE-TEXT-5',
      'INV-MILESTONE-TEXT-6',
      'INV-MILESTONE-TEXT-7',
      'INV-MILESTONE-DONE',
      'INV-FAR-FUTURE-M1',
      'INV-HR-ITEM-1',
      'INV-HR-CONF-M1',
      'INV-MIN-HIDDEN-M1',
      'INV-MIN-VP-M1',
      'INV-MIN-VC-M1',
      'INV-SENT-M1',
      'INV-SUPERSEDED-M1',
      'INV-DISMISSED-M1',
      'INV-ORGB-M1',
      'INV-ORGB-CONF-M1',
      'INV-ORGC-HR-M1',
      'INV-ORGC-CONF-M1',
      'INV-ORGC-MIN-H-M1',
      'INV-ORGC-MIN-V-M1',
      '0312345678',
      '999999',
      '9999991',
      '777777',
      '777778',
      '777779',
      '666666',
      '555555',
      '444444',
      '7777',
      '9999',
      'GBP',
      'EUR',
      '3333331',
      '3333332',
      '3333333',
      '3333334',
    );
    orgBOnlySecrets.push('"888888.25"', '"2500000"', '"JPY"');
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('returns accurate non-confidential counts, day buckets, horizon filtering, and decimal totals with zero leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('obligations_and_milestones_pack');

    const tasksBeforeReadOnly = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const ownerRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    const adminRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en', stageTasks: false },
      { actor: browser(adminA), orgId: orgA },
    );

    const allActorAndOrgIds = [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC];
    for (const res of [ownerRes, adminRes]) {
      expect(res.ai).toBe('off');
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);
      expect(res.stagedTaskIds).toEqual([]);
      expect(res.pack.kind).toBe('obligations_and_milestones_pack');
      if (res.pack.kind === 'obligations_and_milestones_pack') {
        expect(Object.keys(res.pack).sort()).toEqual([
          'counts',
          'dayBuckets',
          'horizonDays',
          'kind',
          'totalsByCurrency',
          'truncated',
        ]);
        expect(Object.keys(res.pack.counts).sort()).toEqual([
          'dueInHorizonMilestonesCount',
          'dueSoon7dMilestonesCount',
          'envelopesWithDueMilestonesCount',
          'overdueMilestonesCount',
          'pendingProposalsCount',
          'proposedMilestonesCount',
          'undatedPendingMilestonesCount',
        ]);
        expect(Object.keys(res.pack.dayBuckets).sort()).toEqual([
          'd0_7',
          'd15_30',
          'd31_90',
          'd8_14',
          'd91_plus',
          'overdue',
        ]);
        for (const item of res.pack.totalsByCurrency) {
          expect(Object.keys(item).sort()).toEqual([
            'currency',
            'dueMilestoneContractTotal',
            'proposedTotal',
          ]);
        }
        expect(res.pack.horizonDays).toBe(30);
        expect(res.pack.counts).toEqual({
          pendingProposalsCount: 3,
          proposedMilestonesCount: 3,
          envelopesWithDueMilestonesCount: 2,
          overdueMilestonesCount: 1,
          dueSoon7dMilestonesCount: 2,
          dueInHorizonMilestonesCount: 4,
          undatedPendingMilestonesCount: 1,
        });
        expect(res.pack.dayBuckets).toEqual({
          overdue: 1,
          d0_7: 2,
          d8_14: 1,
          d15_30: 1,
          d31_90: 1,
          d91_plus: 2,
        });
        expect(res.pack.totalsByCurrency).toEqual([
          { currency: 'USD', proposedTotal: '0.3', dueMilestoneContractTotal: '750.45' },
          { currency: 'VND', proposedTotal: '12000000.5', dueMilestoneContractTotal: '0' },
        ]);
        expect(res.pack.truncated).toBe(false);
      }

      const serialized = JSON.stringify(res);
      for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
        expect(serialized).not.toContain(secret);
      }
      for (const id of allActorAndOrgIds) {
        expect(serialized).not.toContain(id);
      }
    }

    const horizon7Res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 7, language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(horizon7Res.stagedTaskIds).toEqual([]);
    const tasksAfterReadOnly = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    expect(tasksAfterReadOnly).toBe(tasksBeforeReadOnly);
    expect(horizon7Res.pack.kind).toBe('obligations_and_milestones_pack');
    if (horizon7Res.pack.kind === 'obligations_and_milestones_pack') {
      expect(horizon7Res.pack.horizonDays).toBe(7);
      expect(horizon7Res.pack.counts.dueInHorizonMilestonesCount).toBe(2);
      expect(horizon7Res.pack.counts.dueSoon7dMilestonesCount).toBe(2);
      expect(horizon7Res.pack.counts.envelopesWithDueMilestonesCount).toBe(2);
    }
    const serialized7 = JSON.stringify(horizon7Res);
    for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
      expect(serialized7).not.toContain(secret);
    }
    for (const id of allActorAndOrgIds) {
      expect(serialized7).not.toContain(id);
    }
  });

  it('emits zero counts, zero buckets, empty currency totals, truncated = false (>500 confidential rows), and zero staged tasks for confidential-only org', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en', stageTasks: true },
      { actor: browser(ownerC), orgId: orgC },
    );
    expect(res.draftTasks).toEqual([]);
    expect(res.stagedTaskIds).toEqual([]);
    const orgCTasks = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgC],
      )
    ).rows[0]!.cnt;
    expect(orgCTasks).toBe('0');
    expect(res.pack.kind).toBe('obligations_and_milestones_pack');
    if (res.pack.kind === 'obligations_and_milestones_pack') {
      expect(res.pack.counts).toEqual({
        pendingProposalsCount: 0,
        proposedMilestonesCount: 0,
        envelopesWithDueMilestonesCount: 0,
        overdueMilestonesCount: 0,
        dueSoon7dMilestonesCount: 0,
        dueInHorizonMilestonesCount: 0,
        undatedPendingMilestonesCount: 0,
      });
      expect(res.pack.dayBuckets).toEqual({
        overdue: 0,
        d0_7: 0,
        d8_14: 0,
        d15_30: 0,
        d31_90: 0,
        d91_plus: 0,
      });
      expect(res.pack.totalsByCurrency).toEqual([]);
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('isolates Org B obligations and totals from Org A', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en', stageTasks: false },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(res.stagedTaskIds).toEqual([]);
    const orgBTasks = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgB],
      )
    ).rows[0]!.cnt;
    expect(orgBTasks).toBe('0');
    expect(res.pack.kind).toBe('obligations_and_milestones_pack');
    if (res.pack.kind === 'obligations_and_milestones_pack') {
      expect(res.pack.counts).toEqual({
        pendingProposalsCount: 1,
        proposedMilestonesCount: 1,
        envelopesWithDueMilestonesCount: 1,
        overdueMilestonesCount: 1,
        dueSoon7dMilestonesCount: 0,
        dueInHorizonMilestonesCount: 0,
        undatedPendingMilestonesCount: 0,
      });
      expect(res.pack.dayBuckets).toEqual({
        overdue: 1,
        d0_7: 0,
        d8_14: 0,
        d15_30: 0,
        d31_90: 0,
        d91_plus: 0,
      });
      expect(res.pack.totalsByCurrency).toEqual([
        { currency: 'JPY', proposedTotal: '888888.25', dueMilestoneContractTotal: '0' },
        { currency: 'VND', proposedTotal: '0', dueMilestoneContractTotal: '2500000' },
      ]);
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    for (const orgAAgg of ['"12000000.5"', '"750.45"', '"0.3"', '"USD"']) {
      expect(serialized).not.toContain(orgAAgg);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en' },
        { actor: browser(ownerB), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
    await expect(
      app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor: browser(ownerB), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });

    for (const actor of [
      browser(memberA),
      browser(viewerA),
      browser(branchMemberA),
      companyMcp(ownerA, companyGrantA),
      memberMcp(ownerA, memberGrantA),
    ]) {
      await expect(
        app.execute(
          SIGN_VY_OPS_DISPATCH_COMMAND,
          { kind: 'obligations_and_milestones_pack', horizonDays: 30, language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor, orgId: orgA }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    for (const mismatchedOwner of [adminA, ownerB]) {
      await expect(
        app.execute(
          SIGN_VY_OPS_DISPATCH_COMMAND,
          { kind: 'obligations_and_milestones_pack', expectedOwnerUserId: mismatchedOwner },
          { actor: browser(ownerA), orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        app.query(
          SIGN_VY_OPS_READINESS_QUERY,
          { expectedOwnerUserId: mismatchedOwner },
          { actor: browser(ownerA), orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'obligations_and_milestones_pack', expectedOwnerUserId: null },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ROUTINE_OWNER_INELIGIBLE', status: 409 });
    await expect(
      app.query(
        SIGN_VY_OPS_READINESS_QUERY,
        { expectedOwnerUserId: null },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ROUTINE_OWNER_INELIGIBLE', status: 409 });

    const started = await worker.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerA, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId: orgA },
    );
    const vyRt = memberVyRuntime(worker, orgA, { agentId: started.agentId, runId: started.runId });
    await expect(
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'obligations_and_milestones_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      vyRt.query(SIGN_VY_OPS_READINESS_QUERY, {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak task idempotently with zero signing tokens minted and zero obligation mutations', async () => {
    const tasksBefore = (
      await adminPool!.query<{ id: string }>(
        `SELECT id FROM ${ids.schema('kernel')}.task WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows.map((r) => r.id);
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const obligationsBefore = (
      await adminPool!.query<{
        id: string;
        status: string;
        contract_value: string | null;
        currency: string;
        obligations_json: unknown;
        proposal_json: unknown;
        confirmed_by: string | null;
        confirmed_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, status, contract_value::text, currency, obligations_json, proposal_json,
                confirmed_by, confirmed_at, updated_at
         FROM ${ids.schema('sign')}.envelope_obligation
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack4-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'obligations_and_milestones_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    expect(first.stagedTaskIds).toHaveLength(1);
    expect(second.stagedTaskIds).toEqual(first.stagedTaskIds);

    const tasksAfter = (
      await adminPool!.query<{ id: string }>(
        `SELECT id FROM ${ids.schema('kernel')}.task WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows.map((r) => r.id);
    const tasksBeforeSet = new Set(tasksBefore);
    const addedTaskIds = tasksAfter.filter((id) => !tasksBeforeSet.has(id));
    expect(addedTaskIds).toEqual([first.stagedTaskIds[0]!]);

    const taskRow = (
      await adminPool!.query<{ title: string; description: string }>(
        `SELECT title, description FROM ${ids.schema('kernel')}.task WHERE org_id = $1 AND id = $2`,
        [orgA, first.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).toBe('Review eSign operations pack (admin only)');
    expect(taskRow.description).toBe(
      'A non-confidential eSign operations pack is ready for owner or admin review inside the eSign app. Envelope IDs, titles, counts, and amounts are omitted from shared tasks.',
    );
    for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }
    for (const agg of ['12000000', '750.45', '500.25', '250.2', '0.3', '888888', '2500000']) {
      expect(taskRow.title).not.toContain(agg);
      expect(taskRow.description).not.toContain(agg);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(taskRow.title).not.toContain(id);
      expect(taskRow.description).not.toContain(id);
    }

    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const obligationsAfter = (
      await adminPool!.query<{
        id: string;
        status: string;
        contract_value: string | null;
        currency: string;
        obligations_json: unknown;
        proposal_json: unknown;
        confirmed_by: string | null;
        confirmed_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, status, contract_value::text, currency, obligations_json, proposal_json,
                confirmed_by, confirmed_at, updated_at
         FROM ${ids.schema('sign')}.envelope_obligation
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(obligationsAfter).toEqual(obligationsBefore);
  });

  it('fails closed with MODULE_OFF (404) on readiness and dispatch when sign app is disabled', async () => {
    await adminPool!.query(
      `UPDATE ${ids.schema('kernel')}.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor: browser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'obligations_and_milestones_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
