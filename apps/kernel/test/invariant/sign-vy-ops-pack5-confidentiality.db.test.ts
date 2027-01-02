// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 56-3 Pack #5
// bulk_velocity_and_deposit_health_pack (#14192, #14520):
//   - Owner/admin gated non-confidential aggregates across signing velocity, bulk-send
//     velocity, and unmatched frozen VietQR deposits.
//   - Strictly excludes hr_contract (sent and completed), meeting_minutes
//     (retained_org_visible false or true, even when ownerA and adminA are in
//     retained_reader_ids), settled deposits matching paid or waived installments
//     (while keeping deposits whose matching installment is still pending), and
//     cross-org rows.
//   - Verifies DB-level guardrails rejecting envelope_deposit rows on hr_contract and
//     meeting_minutes and rejecting bulk_send_id on non-standalone envelopes.
//   - Confidential-only Org C emits strictly zero counts, null rates/turnarounds, zero
//     day buckets, empty totalsByCurrency, truncated = false, and zero staged tasks.
//   - Bidirectional cross-org isolation between Org A and Org B, plus exact decimal
//     string summation beyond Number.MAX_SAFE_INTEGER (9007199254740992 + 1 =
//     9007199254740993).
//   - Horizon filtering (horizonDays = 7 vs 30) and AI-off determinism.
//   - Zero secret/PII/UUID leaks: envelope/template/bulk-send titles, signer names,
//     memo tokens, secret amounts, and file/envelope/template/bulk-send/grant/org/actor UUIDs.
//   - RBAC fail-closed on both readiness and dispatch for cross-org caller (403 NOT_A_MEMBER),
//     member, viewer, branch-scoped member, company MCP, member MCP, member_vy agent,
//     cross-admin / cross-org expectedOwnerUserId (403 FORBIDDEN), and null
//     expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates strictly one generic zero-leak review task
//     idempotently with zero signing tokens minted and zero signing_event, deposit, or
//     installment mutations.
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

suite('sign.vy_ops Pack #5 bulk_velocity_and_deposit_health_pack RBAC, confidentiality & zero-leak invariants (#14520)', () => {
  const dbName = `ludy_inv_sign_pack5_14520_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let bulkSendIdA = '';
  let hrEnvA = '';
  let minPrivEnvA = '';
  let proofFileA: SeededFile;

  const secretTokens: string[] = [];
  const orgBPrivateSecrets: string[] = [];
  const orgBAllowedTotal = '9007199254740993';
  const orgCOnlySecrets: string[] = [];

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

  async function seedVnTimestamp(offsetDays: number, hourVn: number): Promise<Date> {
    const hh = String(hourVn).padStart(2, '0');
    const res = await adminPool!.query<{ ts: Date }>(
      `SELECT (((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $1::int)::text || ' ' || $2 || ':00:00+07')::timestamptz AS ts`,
      [offsetDays, hh],
    );
    return new Date(res.rows[0]!.ts);
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'completed' | 'declined';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    sentAt: Date;
    completedAt?: Date | null;
    bulkSendId?: string | null;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, bulk_send_id,
         sent_at, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, $14,
         $15, $16, $17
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
        opts.bulkSendId ?? null,
        opts.sentAt,
        isCompleted ? (opts.completedAt ?? new Date(opts.sentAt.getTime() + 6 * 3_600_000)) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedFrozenDeposit(opts: {
    orgId: string;
    envelopeId: string;
    userId: string;
    amount: string;
    memoToken: string;
    dueDays: number | null;
    frozenAt: Date;
    signerNoticeAt?: Date | null;
    proofFile?: SeededFile | null;
  }): Promise<void> {
    await adminPool!.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_deposit (
         org_id, envelope_id, amount, currency, memo_token, due_days,
         snapshot_frozen_at, snapshot_bank_code, snapshot_bank_name,
         snapshot_account_number, snapshot_account_holder,
         signer_notice_at, signer_proof_file_id, signer_proof_filename, signer_proof_sha256,
         created_by
       ) VALUES (
         $1, $2, $3, 'VND', $4, $5,
         $6, 'VCB', 'Vietcombank',
         '0123456789', 'CONG TY THU NGHIEM',
         $7, $8, $9, $10,
         $11
       )`,
      [
        opts.orgId,
        opts.envelopeId,
        opts.amount,
        opts.memoToken,
        opts.dueDays,
        opts.frozenAt,
        opts.signerNoticeAt ?? null,
        opts.proofFile?.id ?? null,
        opts.proofFile ? 'proof.pdf' : null,
        opts.proofFile?.sha256 ?? null,
        opts.userId,
      ],
    );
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
      { ludy_app: 'inv-pack5-app-pw', ludy_worker: 'inv-pack5-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack5-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack5-worker-pw';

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
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'owner-a@inv-pack5.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'admin-a@inv-pack5.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'member-a@inv-pack5.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack5.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'branch-a@inv-pack5.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'owner-b@inv-pack5.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack5-14520',
      subject: randomUUID(),
      email: 'owner-c@inv-pack5.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack5 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack5 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack5 Org C'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('kernel')}.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HCM Branch', 'branch', $2) RETURNING id`,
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
    proofFileA = await seedPdfFile(orgA, ownerA, 'inv-proof-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'inv-hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'inv-min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'inv-std-b');
    const fileHrC = await seedPdfFile(orgC, ownerC, 'inv-hr-c');
    const fileMinC = await seedPdfFile(orgC, ownerC, 'inv-min-c');

    secretTokens.push(fileA.id, proofFileA.id, fileHrA.id, fileMinA.id, fileB.id, fileHrC.id, fileMinC.id);

    // Seed template and bulk send batch for Org A.
    const templateId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'SECRET-TEMPLATE-TITLE-14520', $2, $3, $4, $5, 'passed', 1, 'active', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    bulkSendIdA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.bulk_send (
           org_id, template_id, title, target_role_key, delivery_mode, recipient_count, created_by
         ) VALUES ($1, $2, 'SECRET-BULK-BATCH-14520', 'signer', 'link', 2, $3)
         RETURNING id`,
        [orgA, templateId, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(templateId, bulkSendIdA, 'SECRET-TEMPLATE-TITLE-14520', 'SECRET-BULK-BATCH-14520');

    const sent5d = await seedVnTimestamp(-5, 6);
    const done5d = await seedVnTimestamp(-5, 12);
    const sent1d = await seedVnTimestamp(-1, 6);
    const done1d4h = await seedVnTimestamp(-1, 10);
    const done1d8h = await seedVnTimestamp(-1, 14);
    const sent2d = await seedVnTimestamp(-2, 6);
    const done2d = await seedVnTimestamp(-2, 12);

    // 1. Bulk completed envelope with overdue deposit + signer notice + proof.
    const bulkDoneEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-BULK-OVERDUE-14520',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent5d,
      completedAt: done5d,
      bulkSendId: bulkSendIdA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, role_label, signer_role, delivery_mode, routing_order, status
       ) VALUES ($1, $2, 'SECRET-SIGNER-NAME-14520', 'Signer', 'signer', 'link', 1, 'signed')`,
      [orgA, bulkDoneEnv],
    );
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: bulkDoneEnv,
      userId: ownerA,
      amount: '2000000',
      memoToken: 'CK-OVER01',
      dueDays: 1,
      frozenAt: sent5d,
      signerNoticeAt: done5d,
      proofFile: proofFileA,
    });
    secretTokens.push(bulkDoneEnv, 'SECRET-BULK-OVERDUE-14520', 'SECRET-SIGNER-NAME-14520', 'CK-OVER01');

    // 2. Bulk in-flight envelope (sent).
    const bulkSentEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-BULK-SENT-14520',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
      bulkSendId: bulkSendIdA,
    });
    secretTokens.push(bulkSentEnv, 'SECRET-BULK-SENT-14520');

    // 3. Completed envelope with deposit due within 7 days (dueDate = today + 4d)
    // and a matching PENDING installment (MUST remain in unmatched deposits).
    const soonEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SOON-DEP-14520',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: sent1d,
      completedAt: done1d4h,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: soonEnv,
      userId: ownerA,
      amount: '1500000',
      memoToken: 'CK-SOON01',
      dueDays: 5,
      frozenAt: sent1d,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, memo_token, status, created_by
       ) VALUES ($1, $2, 1, 'Pending Deposit', '1500000', 'VND', 'CK-SOON01', 'pending', $3)`,
      [orgA, soonEnv, ownerA],
    );
    secretTokens.push(soonEnv, 'SECRET-SOON-DEP-14520', 'CK-SOON01');

    // 4. Completed envelope with deposit due within 30 days but beyond 7 days (dueDate = today + 14d).
    const horizonEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HORIZ-DEP-14520',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
      completedAt: done1d8h,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: horizonEnv,
      userId: ownerA,
      amount: '3000000',
      memoToken: 'CK-HORIZ1',
      dueDays: 15,
      frozenAt: sent1d,
    });
    secretTokens.push(horizonEnv, 'SECRET-HORIZ-DEP-14520', 'CK-HORIZ1');

    // 5. Completed envelope with undated frozen deposit (due_days = null).
    const undatedEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-UNDAT-DEP-14520',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent2d,
      completedAt: done2d,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: undatedEnv,
      userId: ownerA,
      amount: '500000',
      memoToken: 'CK-UNDAT1',
      dueDays: null,
      frozenAt: sent2d,
    });
    secretTokens.push(undatedEnv, 'SECRET-UNDAT-DEP-14520', 'CK-UNDAT1');

    // 6. Settled deposit matching PAID installment memo_token (MUST be excluded from unmatched).
    const paidEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-PAID-DEP-14520',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: paidEnv,
      userId: ownerA,
      amount: '4000000',
      memoToken: 'CK-PAID01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, memo_token, status, paid_at, paid_by, created_by
       ) VALUES ($1, $2, 1, 'Paid Deposit', '4000000', 'VND', 'CK-PAID01', 'paid', now(), $3, $3)`,
      [orgA, paidEnv, ownerA],
    );
    secretTokens.push(paidEnv, 'SECRET-PAID-DEP-14520', 'CK-PAID01', '4000000');

    // 7. Settled deposit matching WAIVED installment memo_token (MUST be excluded from unmatched).
    const waivedEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-WAIVED-DEP-14520',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: waivedEnv,
      userId: ownerA,
      amount: '6000000',
      memoToken: 'CK-WAIV01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, memo_token, status, created_by
       ) VALUES ($1, $2, 1, 'Waived Deposit', '6000000', 'VND', 'CK-WAIV01', 'waived', $3)`,
      [orgA, waivedEnv, ownerA],
    );
    secretTokens.push(waivedEnv, 'SECRET-WAIVED-DEP-14520', 'CK-WAIV01', '6000000');

    // 8. Declined non-confidential envelope.
    const declinedEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-DECLINED-14520',
      status: 'declined',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
    });
    secretTokens.push(declinedEnv, 'SECRET-DECLINED-14520');

    // 9. Confidential hr_contract envelopes (completed + sent) MUST be excluded from velocity.
    hrEnvA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-14520',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: sent1d,
      completedAt: done1d4h,
    });
    const hrSentEnvA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-SENT-14520',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: sent1d,
    });
    secretTokens.push(hrEnvA, 'SECRET-HR-CONTRACT-14520', hrSentEnvA, 'SECRET-HR-SENT-14520');

    // 10. Confidential meeting_minutes envelopes (retained_org_visible = false WITH ownerA and adminA
    // in retained_reader_ids, AND retained_org_visible = true) MUST be excluded from velocity.
    minPrivEnvA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MINUTES-PRIV-14520',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: sent1d,
      completedAt: done1d4h,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
    });
    const minPubEnvA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MINUTES-PUB-14520',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: sent1d,
      completedAt: done1d4h,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
    });
    secretTokens.push(
      minPrivEnvA,
      'SECRET-MEETING-MINUTES-PRIV-14520',
      minPubEnvA,
      'SECRET-MEETING-MINUTES-PUB-14520',
    );

    // Org B: cross-org envelopes with decimal-string precision beyond Number.MAX_SAFE_INTEGER
    // (9007199254740992 + 1 = 9007199254740993; IEEE-754 float64 loses the +1).
    const orgBEnv1 = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-ENV1-14520',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileB,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgB,
      envelopeId: orgBEnv1,
      userId: ownerB,
      amount: '9007199254740992',
      memoToken: 'CK-ORGB01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    const orgBEnv2 = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-ENV2-14520',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgB,
      envelopeId: orgBEnv2,
      userId: ownerB,
      amount: '1',
      memoToken: 'CK-ORGB02',
      dueDays: 1,
      frozenAt: sent5d,
    });
    orgBPrivateSecrets.push(
      orgBEnv1,
      orgBEnv2,
      'SECRET-ORGB-ENV1-14520',
      'SECRET-ORGB-ENV2-14520',
      'CK-ORGB01',
      'CK-ORGB02',
      '9007199254740992',
    );

    // Org C: confidential-only org (hr_contract + meeting_minutes) MUST emit zero counts,
    // null rates/turnarounds, empty totals, and zero staged tasks.
    const orgCHrDone = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-DONE-14520',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: sent1d,
      completedAt: done1d4h,
    });
    const orgCHrSent = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-SENT-14520',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: sent1d,
    });
    const orgCHrDeclined = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-DECL-14520',
      status: 'declined',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: sent1d,
    });
    const orgCMinPriv = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PRIV-14520',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      sentAt: sent1d,
      completedAt: done1d4h,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
    });
    const orgCMinPub = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PUB-14520',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      sentAt: sent1d,
      completedAt: done1d4h,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
    });
    // Seed 2,001 additional confidential hr_contract sent envelopes in Org C so a dropped
    // SQL-level confidentiality filter in computeSignAnalyticsSummary() (LIMIT 2001) would
    // leak truncated: true even if JS filtering remained intact.
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope (
         org_id, title, status, routing_mode, source_kind, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status,
         sent_at, created_by
       )
       SELECT
         $1, 'SECRET-ORGC-HR-BULK-' || gs::text, 'sent', 'sequential', 'hr_contract', $2,
         $3, $4, $5, 'passed',
         $6, $7
       FROM pg_catalog.generate_series(1, 2001) AS gs`,
      [orgC, fileHrC.id, fileHrC.storageKey, fileHrC.generation, fileHrC.sha256, sent1d, ownerC],
    );
    orgCOnlySecrets.push(
      orgCHrDone,
      orgCHrSent,
      orgCHrDeclined,
      orgCMinPriv,
      orgCMinPub,
      'SECRET-ORGC-HR-DONE-14520',
      'SECRET-ORGC-HR-SENT-14520',
      'SECRET-ORGC-HR-DECL-14520',
      'SECRET-ORGC-HR-BULK-',
      'SECRET-ORGC-MIN-PRIV-14520',
      'SECRET-ORGC-MIN-PUB-14520',
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces DB guardrails blocking deposits on confidential envelopes and bulk_send_id on non-standalone envelopes', async () => {
    const now = await seedVnTimestamp(-1, 12);
    await expect(
      seedFrozenDeposit({
        orgId: orgA,
        envelopeId: hrEnvA,
        userId: ownerA,
        amount: '100000',
        memoToken: 'CK-HRFORB',
        dueDays: 1,
        frozenAt: now,
      }),
    ).rejects.toThrow(/hr_contract|meeting_minutes|forbidden/i);

    await expect(
      seedFrozenDeposit({
        orgId: orgA,
        envelopeId: minPrivEnvA,
        userId: ownerA,
        amount: '100000',
        memoToken: 'CK-MNFORB',
        dueDays: 1,
        frozenAt: now,
      }),
    ).rejects.toThrow(/hr_contract|meeting_minutes|forbidden/i);

    await expect(
      adminPool!.query(
        `UPDATE ${ids.schema('sign')}.envelope SET bulk_send_id = $1 WHERE org_id = $2 AND id = $3`,
        [bulkSendIdA, orgA, hrEnvA],
      ),
    ).rejects.toThrow(/envelope_bulk_send_source_ck/i);

    await expect(
      adminPool!.query(
        `UPDATE ${ids.schema('sign')}.envelope SET bulk_send_id = $1 WHERE org_id = $2 AND id = $3`,
        [bulkSendIdA, orgA, minPrivEnvA],
      ),
    ).rejects.toThrow(/envelope_bulk_send_source_ck/i);
  });

  it('returns accurate non-confidential velocity and VietQR deposit health totals with AI-off determinism and zero leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('bulk_velocity_and_deposit_health_pack');

    const res30First = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bulk_velocity_and_deposit_health_pack',
        windowDays: 30,
        horizonDays: 30,
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    const res30Second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bulk_velocity_and_deposit_health_pack',
        windowDays: 30,
        horizonDays: 30,
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );

    expect(res30First.ai).toBe('off');
    expect(res30First.autoSent).toBe(0);
    expect(res30First.autoSigned).toBe(0);
    expect(res30First.tokensMinted).toBe(0);
    expect(res30First.pack).toEqual(res30Second.pack);
    expect(res30First.draftTasks).toEqual(res30Second.draftTasks);
    expect(res30First.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (res30First.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(res30First.pack.velocity).toEqual({
        sentCount: 8,
        completedCount: 6,
        inProgressCount: 1,
        declinedCount: 1,
        expiredCount: 0,
        completionRatePct: '75.0',
        avgTurnaroundHours: '6.0',
        medianTurnaroundHours: '6.0',
        bulkSentCount: 2,
        bulkCompletedCount: 1,
        bulkInProgressCount: 1,
        bulkConversionRatePct: '50.0',
        bulkMedianTurnaroundHours: '6.0',
        bulkAvgTurnaroundHours: '6.0',
        truncated: false,
      });
      expect(res30First.pack.deposits).toEqual({
        frozenUnmatchedCount: 4,
        overdueCount: 1,
        dueSoon7dCount: 1,
        dueInHorizonCount: 2,
        undatedCount: 1,
        signerNoticedCount: 1,
        withProofCount: 1,
        dayBuckets: {
          overdue: 1,
          d0_7: 1,
          d8_14: 1,
          d15_30: 0,
          d31_90: 0,
          d91_plus: 0,
        },
        totalsByCurrency: [
          {
            currency: 'VND',
            frozenUnmatchedTotal: '7000000',
            overdueTotal: '2000000',
            dueSoon7dTotal: '1500000',
          },
        ],
        truncated: false,
      });
      expect(res30First.pack.truncated).toBe(false);
    }

    // Horizon 7d narrows dueInHorizonCount from 2 to 1 while keeping dayBuckets intact.
    const res7 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bulk_velocity_and_deposit_health_pack',
        windowDays: 30,
        horizonDays: 7,
        language: 'en',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res7.ai).toBe('off');
    expect(res7.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (res7.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(res7.pack.deposits.dueInHorizonCount).toBe(1);
      expect(res7.pack.deposits.overdueCount).toBe(1);
      expect(res7.pack.deposits.dueSoon7dCount).toBe(1);
      expect(res7.pack.deposits.dayBuckets).toEqual({
        overdue: 1,
        d0_7: 1,
        d8_14: 1,
        d15_30: 0,
        d31_90: 0,
        d91_plus: 0,
      });
    }

    const serialized = JSON.stringify({ readiness, res30First, res7 });
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, orgBAllowedTotal, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of [
      ownerA,
      adminA,
      memberA,
      viewerA,
      branchMemberA,
      ownerB,
      ownerC,
      orgA,
      orgB,
      orgC,
      companyGrantA,
      memberGrantA,
    ]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('emits strictly zero velocity/deposit counts and stages zero tasks for confidential-only Org C', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bulk_velocity_and_deposit_health_pack',
        windowDays: 30,
        horizonDays: 30,
        language: 'en',
        stageTasks: true,
      },
      { actor: browser(ownerC), orgId: orgC },
    );
    expect(res.ai).toBe('off');
    expect(res.autoSent).toBe(0);
    expect(res.autoSigned).toBe(0);
    expect(res.tokensMinted).toBe(0);
    expect(res.draftTasks).toEqual([]);
    expect(res.stagedTaskIds).toEqual([]);

    const orgCTasks = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgC],
      )
    ).rows[0]!.cnt;
    expect(orgCTasks).toBe('0');

    expect(res.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (res.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(res.pack.velocity).toEqual({
        sentCount: 0,
        completedCount: 0,
        inProgressCount: 0,
        declinedCount: 0,
        expiredCount: 0,
        completionRatePct: null,
        avgTurnaroundHours: null,
        medianTurnaroundHours: null,
        bulkSentCount: 0,
        bulkCompletedCount: 0,
        bulkInProgressCount: 0,
        bulkConversionRatePct: null,
        bulkMedianTurnaroundHours: null,
        bulkAvgTurnaroundHours: null,
        truncated: false,
      });
      expect(res.pack.deposits).toEqual({
        frozenUnmatchedCount: 0,
        overdueCount: 0,
        dueSoon7dCount: 0,
        dueInHorizonCount: 0,
        undatedCount: 0,
        signerNoticedCount: 0,
        withProofCount: 0,
        dayBuckets: {
          overdue: 0,
          d0_7: 0,
          d8_14: 0,
          d15_30: 0,
          d31_90: 0,
          d91_plus: 0,
        },
        totalsByCurrency: [],
        truncated: false,
      });
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, orgBAllowedTotal, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of [
      ownerA,
      adminA,
      memberA,
      viewerA,
      branchMemberA,
      ownerB,
      ownerC,
      orgA,
      orgB,
      orgC,
      companyGrantA,
      memberGrantA,
    ]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('isolates Org B from Org A and preserves exact decimal-string totals beyond MAX_SAFE_INTEGER', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'bulk_velocity_and_deposit_health_pack',
        windowDays: 30,
        horizonDays: 30,
        language: 'en',
        stageTasks: false,
      },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(res.ai).toBe('off');
    expect(res.stagedTaskIds).toEqual([]);
    const orgBTasks = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgB],
      )
    ).rows[0]!.cnt;
    expect(orgBTasks).toBe('0');

    expect(res.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (res.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(res.pack.velocity).toEqual({
        sentCount: 2,
        completedCount: 2,
        inProgressCount: 0,
        declinedCount: 0,
        expiredCount: 0,
        completionRatePct: '100.0',
        avgTurnaroundHours: '6.0',
        medianTurnaroundHours: '6.0',
        bulkSentCount: 0,
        bulkCompletedCount: 0,
        bulkInProgressCount: 0,
        bulkConversionRatePct: null,
        bulkMedianTurnaroundHours: null,
        bulkAvgTurnaroundHours: null,
        truncated: false,
      });
      expect(res.pack.deposits).toEqual({
        frozenUnmatchedCount: 2,
        overdueCount: 2,
        dueSoon7dCount: 0,
        dueInHorizonCount: 0,
        undatedCount: 0,
        signerNoticedCount: 0,
        withProofCount: 0,
        dayBuckets: {
          overdue: 2,
          d0_7: 0,
          d8_14: 0,
          d15_30: 0,
          d31_90: 0,
          d91_plus: 0,
        },
        totalsByCurrency: [
          {
            currency: 'VND',
            frozenUnmatchedTotal: '9007199254740993',
            overdueTotal: '9007199254740993',
            dueSoon7dTotal: '0',
          },
        ],
        truncated: false,
      });
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const orgAToken of ['"7000000"', '"2000000"', '"1500000"']) {
      expect(serialized).not.toContain(orgAToken);
    }
    for (const id of [
      ownerA,
      adminA,
      memberA,
      viewerA,
      branchMemberA,
      ownerB,
      ownerC,
      orgA,
      orgB,
      orgC,
      companyGrantA,
      memberGrantA,
    ]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bulk_velocity_and_deposit_health_pack', windowDays: 30, horizonDays: 30, language: 'en' },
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
          { kind: 'bulk_velocity_and_deposit_health_pack', windowDays: 30, horizonDays: 30, language: 'en' },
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
          { kind: 'bulk_velocity_and_deposit_health_pack', expectedOwnerUserId: mismatchedOwner },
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
        { kind: 'bulk_velocity_and_deposit_health_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'bulk_velocity_and_deposit_health_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      vyRt.query(SIGN_VY_OPS_READINESS_QUERY, {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently with zero signing tokens minted and zero row mutations', async () => {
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
    const eventsBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_event WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const depositsBefore = (
      await adminPool!.query<{
        id: string;
        amount: string;
        memo_token: string;
        snapshot_frozen_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, amount::text, memo_token, snapshot_frozen_at, updated_at
         FROM ${ids.schema('sign')}.envelope_deposit
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const installmentsBefore = (
      await adminPool!.query<{
        id: string;
        status: string;
        amount: string;
        memo_token: string;
        updated_at: Date;
      }>(
        `SELECT id, status, amount::text, memo_token, updated_at
         FROM ${ids.schema('sign')}.envelope_installment
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack5-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bulk_velocity_and_deposit_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'bulk_velocity_and_deposit_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    expect(first.ai).toBe('off');
    expect(first.autoSent).toBe(0);
    expect(first.autoSigned).toBe(0);
    expect(first.tokensMinted).toBe(0);
    expect(first.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (first.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(first.pack.velocity).toEqual({
        sentCount: 8,
        completedCount: 6,
        inProgressCount: 1,
        declinedCount: 1,
        expiredCount: 0,
        completionRatePct: '75.0',
        avgTurnaroundHours: '6.0',
        medianTurnaroundHours: '6.0',
        bulkSentCount: 2,
        bulkCompletedCount: 1,
        bulkInProgressCount: 1,
        bulkConversionRatePct: '50.0',
        bulkMedianTurnaroundHours: '6.0',
        bulkAvgTurnaroundHours: '6.0',
        truncated: false,
      });
      expect(first.pack.deposits).toEqual({
        frozenUnmatchedCount: 4,
        overdueCount: 1,
        dueSoon7dCount: 1,
        dueInHorizonCount: 2,
        undatedCount: 1,
        signerNoticedCount: 1,
        withProofCount: 1,
        dayBuckets: {
          overdue: 1,
          d0_7: 1,
          d8_14: 1,
          d15_30: 0,
          d31_90: 0,
          d91_plus: 0,
        },
        totalsByCurrency: [
          {
            currency: 'VND',
            frozenUnmatchedTotal: '7000000',
            overdueTotal: '2000000',
            dueSoon7dTotal: '1500000',
          },
        ],
        truncated: false,
      });
      expect(first.pack.truncated).toBe(false);
    }
    const adminSerialized = JSON.stringify(first);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, orgBAllowedTotal, ...orgCOnlySecrets]) {
      expect(adminSerialized).not.toContain(secret);
    }
    for (const id of [
      ownerA,
      adminA,
      memberA,
      viewerA,
      branchMemberA,
      ownerB,
      ownerC,
      orgA,
      orgB,
      orgC,
      companyGrantA,
      memberGrantA,
    ]) {
      expect(adminSerialized).not.toContain(id);
    }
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
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, orgBAllowedTotal, ...orgCOnlySecrets]) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }
    for (const agg of ['7000000', '2000000', '1500000', '3000000', '500000', '75.0']) {
      expect(taskRow.title).not.toContain(agg);
      expect(taskRow.description).not.toContain(agg);
    }
    for (const id of [
      ownerA,
      adminA,
      memberA,
      viewerA,
      branchMemberA,
      ownerB,
      ownerC,
      orgA,
      orgB,
      orgC,
      companyGrantA,
      memberGrantA,
    ]) {
      expect(taskRow.title).not.toContain(id);
      expect(taskRow.description).not.toContain(id);
    }

    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const eventsAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_event WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const depositsAfter = (
      await adminPool!.query<{
        id: string;
        amount: string;
        memo_token: string;
        snapshot_frozen_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, amount::text, memo_token, snapshot_frozen_at, updated_at
         FROM ${ids.schema('sign')}.envelope_deposit
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const installmentsAfter = (
      await adminPool!.query<{
        id: string;
        status: string;
        amount: string;
        memo_token: string;
        updated_at: Date;
      }>(
        `SELECT id, status, amount::text, memo_token, updated_at
         FROM ${ids.schema('sign')}.envelope_installment
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(depositsAfter).toEqual(depositsBefore);
    expect(installmentsAfter).toEqual(installmentsBefore);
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
        { kind: 'bulk_velocity_and_deposit_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
