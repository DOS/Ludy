// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 45-5 sign.vy_ops.dispatch bulk_velocity_and_deposit_health_pack (#14192):
// - Reuses computeSignAnalyticsSummary and envelope_deposit aggregate query pattern while explicitly
//   excluding hr_contract, meeting_minutes, retained_org_visible = false (even when ownerA is in
//   retained_reader_ids), settled deposits (paid/waived matching memo_token), and cross-org rows.
// - Zero leaked envelope UUIDs, titles, signer names, memo tokens, user IDs, template IDs, or secret amounts.
// - Fails closed (403 FORBIDDEN) for member, viewer, branch-scoped member, MCP (company & member),
//   and agent (member_vy) callers; enforces expectedOwnerUserId (403/409) and MODULE_OFF (404).
// - Optional stageTasks: true creates exactly one generic zero-count/zero-ID/zero-title/zero-amount
//   task idempotently, mints zero signing tokens, and works with AI off.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SIGN_VY_OPS_DISPATCH_COMMAND,
  SIGN_VY_OPS_READINESS_QUERY,
  type SignVyOpsDispatchResult,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SeededFile {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: string;
  readonly sha256: string;
}

suite('sign.vy_ops.dispatch bulk_velocity_and_deposit_health_pack DB integration (#14192)', () => {
  const dbName = `ludy_sign_vy_vel_dep_14192_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let branchMemberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let companyGrantA = '';
  let memberGrantA = '';

  const secretTokens: string[] = [];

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
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_kernel.file (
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
      `INSERT INTO ludy_sign.envelope (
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
        isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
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
      `INSERT INTO ludy_sign.envelope_deposit (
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
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'vel-app-pw', ludy_worker: 'vel-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'vel-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'vel-worker-pw';

    adminPool = new pg.Pool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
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
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'owner-a@vel-14192.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'admin-a@vel-14192.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'member-a@vel-14192.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'viewer-a@vel-14192.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'branch-a@vel-14192.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vel-14192',
      subject: randomUUID(),
      email: 'owner-b@vel-14192.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy Vel Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy Vel Org B'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HCM Branch', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
      [orgA, adminA, memberA, viewerA, branchMemberA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgA, branchMemberA, branchEntityA, ownerA],
    );

    await adminPool.query(
      `UPDATE ludy_kernel.tenant
       SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'meetings']::text[])),
           mcp_member_grants = true
       WHERE org_id = ANY($1::uuid[])`,
      [[orgA, orgB]],
    );

    companyGrantA = randomUUID();
    memberGrantA = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgA, companyGrantA, ownerA, `client-${companyGrantA}`, `oauth-${companyGrantA}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [orgA, memberGrantA, ownerA, `client-${memberGrantA}`, `oauth-${memberGrantA}`],
    );

    const fileA = await seedPdfFile(orgA, ownerA, 'std-a');
    const proofFileA = await seedPdfFile(orgA, ownerA, 'proof-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'std-b');

    // Seed template + bulk send batch for orgA.
    const templateId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (
           org_id, title, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, status, created_by
         ) VALUES ($1, 'SECRET-TEMPLATE-TITLE-14192', $2, $3, $4, $5, 'passed', 'active', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const bulkSendId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.bulk_send (
           org_id, template_id, title, target_role_key, delivery_mode, recipient_count, created_by
         ) VALUES ($1, $2, 'SECRET-BULK-BATCH-14192', 'signer', 'link', 2, $3)
         RETURNING id`,
        [orgA, templateId, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(templateId, bulkSendId, 'SECRET-TEMPLATE-TITLE-14192', 'SECRET-BULK-BATCH-14192');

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
      title: 'SECRET-BULK-OVERDUE-14192',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent5d,
      completedAt: done5d,
      bulkSendId,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, name, signer_role, delivery_mode, routing_order, status
       ) VALUES ($1, $2, 'SECRET-SIGNER-NAME-14192', 'signer', 'link', 1, 'signed')`,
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
    secretTokens.push(bulkDoneEnv, 'SECRET-BULK-OVERDUE-14192', 'SECRET-SIGNER-NAME-14192', 'CK-OVER01');

    // 2. Bulk in-flight envelope (sent).
    const bulkSentEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-BULK-SENT-14192',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
      bulkSendId,
    });
    secretTokens.push(bulkSentEnv, 'SECRET-BULK-SENT-14192');

    // 3. Completed envelope with deposit due within 7 days (dueDate = today + 4d).
    const soonEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SOON-DEP-14192',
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
    secretTokens.push(soonEnv, 'SECRET-SOON-DEP-14192', 'CK-SOON01');

    // 4. Completed envelope with deposit due within 30 days (dueDate = today + 14d).
    const horizonEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HORIZ-DEP-14192',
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
    secretTokens.push(horizonEnv, 'SECRET-HORIZ-DEP-14192', 'CK-HORIZ1');

    // 5. Completed envelope with undated frozen deposit (due_days = null).
    const undatedEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-UNDAT-DEP-14192',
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
    secretTokens.push(undatedEnv, 'SECRET-UNDAT-DEP-14192', 'CK-UNDAT1');

    // 6. Completed envelope with settled deposit matching paid installment memo_token (excluded from unmatched).
    const settledEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-PAID-DEP-14192',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: settledEnv,
      userId: ownerA,
      amount: '4000000',
      memoToken: 'CK-PAID01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, memo_token, status, paid_at, paid_by, created_by
       ) VALUES ($1, $2, 1, 'Deposit', '4000000', 'VND', 'CK-PAID01', 'paid', now(), $3, $3)`,
      [orgA, settledEnv, ownerA],
    );
    secretTokens.push(settledEnv, 'SECRET-PAID-DEP-14192', 'CK-PAID01', '4000000');

    // 7. Declined non-confidential envelope.
    const declinedEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-DECLINED-14192',
      status: 'declined',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
    });
    secretTokens.push(declinedEnv, 'SECRET-DECLINED-14192');

    // 8. Confidential hr_contract envelope (MUST be excluded from computeSignAnalyticsSummary via explicit filter).
    const hrEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-14192',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: sent1d,
      completedAt: new Date(sent1d.getTime() + 3_600_000),
    });
    secretTokens.push(hrEnv, 'SECRET-HR-CONTRACT-14192');

    // 9. Confidential meeting_minutes envelope with ownerA in retained_reader_ids (MUST be excluded).
    const minEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MINUTES-14192',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: sent1d,
      completedAt: new Date(sent1d.getTime() + 3_600_000),
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    secretTokens.push(minEnv, 'SECRET-MEETING-MINUTES-14192');

    // 10. Private retained standalone envelope (retained_org_visible = false) with deposit (MUST be excluded).
    const privEnv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-PRIVATE-RETAINED-14192',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent1d,
      completedAt: new Date(sent1d.getTime() + 3_600_000),
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: privEnv,
      userId: ownerA,
      amount: '9999999',
      memoToken: 'CK-PRIV01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    secretTokens.push(privEnv, 'SECRET-PRIVATE-RETAINED-14192', 'CK-PRIV01', '9999999');

    // 11. Cross-org orgB envelope + deposit (MUST be excluded from orgA).
    const orgBEnv = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-14192',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileB,
      sentAt: sent5d,
      completedAt: done5d,
    });
    await seedFrozenDeposit({
      orgId: orgB,
      envelopeId: orgBEnv,
      userId: ownerB,
      amount: '8888888',
      memoToken: 'CK-ORGB01',
      dueDays: 1,
      frozenAt: sent5d,
    });
    secretTokens.push(orgBEnv, 'SECRET-ORGB-14192', 'CK-ORGB01', '8888888');
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('returns accurate non-confidential velocity and VietQR deposit health totals excluding hr_contract, meeting_minutes, private retained, and settled rows', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toContain('bulk_velocity_and_deposit_health_pack');

    const res = await app.execute<SignVyOpsDispatchResult>(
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
    expect(res.ai).toBe('off');
    expect(res.autoSent).toBe(0);
    expect(res.autoSigned).toBe(0);
    expect(res.tokensMinted).toBe(0);
    expect(res.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
    if (res.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
      expect(res.pack.velocity).toEqual({
        sentCount: 7,
        completedCount: 5,
        inProgressCount: 1,
        declinedCount: 1,
        expiredCount: 0,
        completionRatePct: '71.4',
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
      expect(res.pack.deposits).toEqual({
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
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain(ownerA);
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, and cross-admin callers', async () => {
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
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'bulk_velocity_and_deposit_health_pack',
          expectedOwnerUserId: ownerB,
        },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'bulk_velocity_and_deposit_health_pack',
          expectedOwnerUserId: null,
        },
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
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-vel-${randomUUID().slice(0, 12)}`;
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
    expect(first.stagedTaskIds).toHaveLength(1);
    expect(second.stagedTaskIds).toEqual(first.stagedTaskIds);

    const taskRow = (
      await adminPool!.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgA, first.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).toBe('Review eSign operations pack (admin only)');
    for (const secret of secretTokens) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }

    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    expect(tokensAfter).toBe(tokensBefore);
  });

  it('fails closed with MODULE_OFF (404) when sign app is disabled', async () => {
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'bulk_velocity_and_deposit_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
