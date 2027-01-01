// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 41-2 sign.vy_ops.* (#14017):
//   - All 3 non-confidential packs return accurate org-scoped aggregate counts & decimal totals:
//     renewal_and_expiry_pack, post_seal_handoff_pack, stuck_signers_and_installments_pack.
//   - Strictly excludes hr_contract, meeting_minutes, and retained_org_visible = false everywhere
//     (even when ownerA IS in retained_reader_ids).
//   - Zero leaked envelope UUIDs, titles, signer names, emails, or confidential amounts.
//   - Strictly blocks non-admin members, branch-scoped callers, MCP callers (company & member),
//     and agent (member_vy) callers with 403 FORBIDDEN.
//   - Enforces expectedOwnerUserId cross-admin (403) and null-owner (409 ROUTINE_OWNER_INELIGIBLE).
//   - Cross-org isolation and disabled sign app fail-closed (readiness.appEnabled = false, dispatch 404).
//   - Optional stageTasks: true creates exactly one generic zero-count, zero-ID, zero-title, zero-amount
//     review task and is idempotent on replay with the same idempotencyKey.
//   - Zero auto-send, zero auto-sign, zero signing tokens minted.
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

suite('sign.vy_ops.* confidentiality, RBAC, branch-scope & zero-side-effect invariants (#14017)', () => {
  const dbName = `ludy_inv_sign_vy_ops_14017_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let ids: DbIdentifiers;
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let branchMemberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let companyGrantA = '';
  let memberGrantA = '';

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

  const secretTokens: string[] = [];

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

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'in_progress' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    sourceId?: string | null;
    file: SeededFile;
    sentHoursAgo?: number;
    completedHoursAgo?: number | null;
    expiresInHours?: number | null;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const sentAt = new Date(Date.now() - (opts.sentHoursAgo ?? 24) * 3_600_000);
    const completedAt =
      isCompleted && opts.completedHoursAgo !== null
        ? new Date(Date.now() - (opts.completedHoursAgo ?? 2) * 3_600_000)
        : null;
    const expiresAt =
      opts.expiresInHours !== undefined && opts.expiresInHours !== null
        ? new Date(Date.now() + opts.expiresInHours * 3_600_000)
        : null;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at,
         expires_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, $14, $15,
         $16, $17
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        opts.sourceId ?? (isMinutes ? randomUUID() : null),
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        sentAt,
        completedAt,
        expiresAt,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedObligation(opts: {
    orgId: string;
    envelopeId: string;
    userId: string;
    offsetDays: number;
    renewalNoticeDays: number | null;
    counterpartyName: string;
  }): Promise<void> {
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, counterparty_name, expiry_date, renewal_notice_days, auto_renew, status, confirmed_by, confirmed_at
       ) VALUES (
         $1, $2, $3, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $4::int, $5, false, 'confirmed', $6, pg_catalog.now()
       )`,
      [opts.orgId, opts.envelopeId, opts.counterpartyName, opts.offsetDays, opts.renewalNoticeDays, opts.userId],
    );
  }

  async function seedSigner(opts: {
    orgId: string;
    envelopeId: string;
    name: string;
    email: string;
    viewedHoursAgo: number;
  }): Promise<void> {
    const viewedAt = new Date(Date.now() - opts.viewedHoursAgo * 3_600_000);
    await adminPool!.query(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status, viewed_at
       ) VALUES ($1, $2, $3, 's1', 1, 'signer', 'Signer', $4, $5, 'email', 'viewed', $6)`,
      [opts.orgId, randomUUID(), opts.envelopeId, opts.name, opts.email, viewedAt],
    );
  }

  async function seedInstallment(opts: {
    orgId: string;
    envelopeId: string;
    userId: string;
    seq: number;
    label: string;
    amount: string;
    offsetDays: number;
    memoToken: string;
    autoRemindEnabled?: boolean;
  }): Promise<void> {
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, auto_remind_enabled, created_by, updated_by
       ) VALUES (
         $1, $2, $3, $4, $5::numeric, 'VND',
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $6::int,
         $7, 'pending', $8, $9, $9
       )`,
      [
        opts.orgId,
        opts.envelopeId,
        opts.seq,
        opts.label,
        opts.amount,
        opts.offsetDays,
        opts.memoToken,
        opts.autoRemindEnabled ?? false,
        opts.userId,
      ],
    );
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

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
      issuer: 'inv-sign-vy-ops-14017',
      subject: randomUUID(),
      email: 'owner-a@inv-14017.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-vy-ops-14017',
      subject: randomUUID(),
      email: 'admin-a@inv-14017.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-vy-ops-14017',
      subject: randomUUID(),
      email: 'member-a@inv-14017.test',
      name: 'Member A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-vy-ops-14017',
      subject: randomUUID(),
      email: 'branch-a@inv-14017.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-vy-ops-14017',
      subject: randomUUID(),
      email: 'owner-b@inv-14017.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Vy Ops Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Vy Ops Org B'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HCM Branch', 'branch', $2) RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgA, adminA, memberA, branchMemberA],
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

    const fileA = await seedPdfFile(orgA, ownerA, 'normal-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'hr-secret-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'min-secret-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'normal-b');

    // Non-confidential completed revenue contract: renewal upcoming in 10d (notice window 30d),
    // pending post-seal handoff (revenue), overdue VND installment 15000000 + dueSoon 7d 25000000.
    const envRevId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-TITLE-REV-CONTRACT',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentHoursAgo: 48,
      completedHoursAgo: 24,
    });
    secretTokens.push(envRevId, 'SECRET-TITLE-REV-CONTRACT', 'SECRET-PARTY-ALPHA');
    await seedObligation({
      orgId: orgA,
      envelopeId: envRevId,
      userId: ownerA,
      offsetDays: 10,
      renewalNoticeDays: 30,
      counterpartyName: 'SECRET-PARTY-ALPHA',
    });
    await seedInstallment({
      orgId: orgA,
      envelopeId: envRevId,
      userId: ownerA,
      seq: 1,
      label: 'Overdue installment',
      amount: '15000000',
      offsetDays: -5,
      memoToken: 'TT-14017A1',
      autoRemindEnabled: true,
    });
    await seedInstallment({
      orgId: orgA,
      envelopeId: envRevId,
      userId: ownerA,
      seq: 2,
      label: 'Due soon installment',
      amount: '25000000',
      offsetDays: 3,
      memoToken: 'TT-14017A2',
      autoRemindEnabled: false,
    });

    // Non-confidential completed expense contract (direction inferred from title via post-seal.ts).
    const envExpId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Mua sam thiet bi van phong SECRET-EXP',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentHoursAgo: 72,
      completedHoursAgo: 12,
    });
    secretTokens.push(envExpId, 'SECRET-EXP');

    // Non-confidential completed contract expiring in 45d with 60d notice window:
    // MUST surface in noticeWindowDueCount even when horizonDays = 30.
    const envNoticeBeyondId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-NOTICE-BEYOND',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentHoursAgo: 96,
      completedHoursAgo: 48,
    });
    secretTokens.push(envNoticeBeyondId, 'SECRET-NOTICE-BEYOND');
    await seedObligation({
      orgId: orgA,
      envelopeId: envNoticeBeyondId,
      userId: ownerA,
      offsetDays: 45,
      renewalNoticeDays: 60,
      counterpartyName: 'SECRET-PARTY-BETA',
    });
    secretTokens.push('SECRET-PARTY-BETA');

    // Non-confidential sent envelope: expiring in 24h, stuck signer viewed 60h ago,
    // AND a pending overdue installment (5000000 VND) matching today-and-reminders.ts.
    const envStuckId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-TITLE-STUCK',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      sentHoursAgo: 72,
      expiresInHours: 24,
    });
    secretTokens.push(envStuckId, 'SECRET-TITLE-STUCK', 'SECRET-SIGNER-NAME', 'secret-signer@example.test');
    await seedSigner({
      orgId: orgA,
      envelopeId: envStuckId,
      name: 'SECRET-SIGNER-NAME',
      email: 'secret-signer@example.test',
      viewedHoursAgo: 60,
    });
    await seedInstallment({
      orgId: orgA,
      envelopeId: envStuckId,
      userId: ownerA,
      seq: 1,
      label: 'Sent overdue installment',
      amount: '5000000',
      offsetDays: -2,
      memoToken: 'TT-14017S1',
      autoRemindEnabled: false,
    });

    // Confidential hr_contract completed: must be excluded from renewals, post-seal, pulse, installments.
    const envHrDoneId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'HR-CONFIDENTIAL-SALARY-999000000',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentHoursAgo: 96,
      completedHoursAgo: 12,
    });
    secretTokens.push(envHrDoneId, 'HR-CONFIDENTIAL-SALARY-999000000', '999000000');
    await seedObligation({
      orgId: orgA,
      envelopeId: envHrDoneId,
      userId: ownerA,
      offsetDays: 5,
      renewalNoticeDays: 14,
      counterpartyName: 'HR-EMPLOYEE-SECRET',
    });
    await seedInstallment({
      orgId: orgA,
      envelopeId: envHrDoneId,
      userId: ownerA,
      seq: 1,
      label: 'HR secret',
      amount: '999000000',
      offsetDays: -10,
      memoToken: 'TT-14017HR',
      autoRemindEnabled: true,
    });

    // Confidential hr_contract sent: stuck >48h & expiring soon, must be excluded.
    const envHrSentId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'HR-SENT-STUCK',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentHoursAgo: 96,
      expiresInHours: 12,
    });
    secretTokens.push(envHrSentId, 'HR-SENT-STUCK');
    await seedSigner({
      orgId: orgA,
      envelopeId: envHrSentId,
      name: 'HR-SIGNER-SECRET',
      email: 'hr-secret@example.test',
      viewedHoursAgo: 80,
    });

    // Confidential completed meeting_minutes with retained_org_visible = false (even though ownerA IS a reader!).
    const envMinDoneId = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'PRIVATE-BOARD-MINUTES',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentHoursAgo: 48,
      completedHoursAgo: 6,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    secretTokens.push(envMinDoneId, 'PRIVATE-BOARD-MINUTES');
    await seedObligation({
      orgId: orgA,
      envelopeId: envMinDoneId,
      userId: ownerA,
      offsetDays: 3,
      renewalNoticeDays: 10,
      counterpartyName: 'BOARD-SECRET',
    });

    // Cross-org envelope in Org B: must never leak into Org A counts.
    const envOrgBId = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-ENVELOPE',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileB,
      sentHoursAgo: 24,
      completedHoursAgo: 2,
    });
    await seedObligation({
      orgId: orgB,
      envelopeId: envOrgBId,
      userId: ownerB,
      offsetDays: 200,
      renewalNoticeDays: 365,
      counterpartyName: 'ORG-B-PARTY',
    });
    secretTokens.push(envOrgBId, 'ORG-B-ENVELOPE', 'ORG-B-PARTY');
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('returns accurate non-confidential counts & decimal totals for all 3 packs with zero leaked PII/IDs/confidential rows', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks.length).toBeGreaterThanOrEqual(3);
    expect(readiness.supportedPacks).toEqual(
      expect.arrayContaining([
        'renewal_and_expiry_pack',
        'post_seal_handoff_pack',
        'stuck_signers_and_installments_pack',
      ]),
    );

    const renewal = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'renewal_and_expiry_pack', horizonDays: 30, language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(renewal.pack.kind).toBe('renewal_and_expiry_pack');
    if (renewal.pack.kind === 'renewal_and_expiry_pack') {
      expect(renewal.pack.counts.upcomingRenewalsCount).toBe(1);
      expect(renewal.pack.counts.noticeWindowDueCount).toBe(2);
      expect(renewal.pack.counts.noticeWindowBeyondHorizonCount).toBe(1);
      expect(renewal.pack.counts.overdueRenewalsCount).toBe(0);
      expect(renewal.pack.counts.expiringSoonSentCount).toBe(1);
      expect(renewal.pack.counts.expiringSoonHorizonCount).toBe(1);
      expect(renewal.pack.alerts.length).toBe(3);
    }
    expect(renewal.draftTasks.find((t) => t.key === 'sign.renewals_review')?.count).toBe(2);
    expect(renewal.autoSent).toBe(0);
    expect(renewal.autoSigned).toBe(0);
    expect(renewal.tokensMinted).toBe(0);

    const postSeal = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'post_seal_handoff_pack', language: 'en', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(postSeal.pack.kind).toBe('post_seal_handoff_pack');
    if (postSeal.pack.kind === 'post_seal_handoff_pack') {
      expect(postSeal.pack.counts.totalPending).toBe(3);
      expect(postSeal.pack.counts.revenuePending).toBe(2);
      expect(postSeal.pack.counts.expensePending).toBe(1);
      expect(postSeal.pack.counts.internalPending).toBe(0);
      expect(postSeal.pack.counts.missingInvoiceDraftCount).toBe(2);
      expect(postSeal.pack.counts.missingExpenseRefCount).toBe(1);
    }

    const stuck = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'stuck_signers_and_installments_pack', windowDays: 30, horizonDays: 30, language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(stuck.pack.kind).toBe('stuck_signers_and_installments_pack');
    if (stuck.pack.kind === 'stuck_signers_and_installments_pack') {
      // Non-confidential envelopes: envRevId, envExpId, envNoticeBeyondId, envStuckId (4 sent, 3 completed);
      // excludes hr_contract & meeting_minutes.
      expect(stuck.pack.pulse.sentCount).toBe(4);
      expect(stuck.pack.pulse.completedCount).toBe(3);
      expect(stuck.pack.pulse.stuckViewed48hCount).toBe(1);
      expect(stuck.pack.pulse.truncated).toBe(false);
      // Includes overdue installment on completed envRevId (15M) + sent envStuckId (5M) = 20M VND.
      expect(stuck.pack.installments.overdueCount).toBe(2);
      expect(stuck.pack.installments.dueSoon7dCount).toBe(1);
      expect(stuck.pack.installments.autoRemindEnabledCount).toBe(1);
      expect(stuck.pack.installments.totalsByCurrency).toEqual([
        { currency: 'VND', overdueTotal: '20000000', dueSoon7dTotal: '25000000' },
      ]);
    }

    // Zero sensitive tokens leaked in any response payload.
    const serialized = JSON.stringify({ readiness, renewal, postSeal, stuck });
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('fails closed for non-admin, branch-scoped, MCP, and agent callers and enforces owner guards', async () => {
    await expect(
      app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor: browser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'post_seal_handoff_pack' },
        { actor: browser(branchMemberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(ownerA, companyGrantA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'renewal_and_expiry_pack' },
        { actor: memberMcp(ownerA, memberGrantA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const started = await worker.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: ownerA, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId: orgA },
    );
    const vyRt = memberVyRuntime(worker, orgA, { agentId: started.agentId, runId: started.runId });
    await expect(vyRt.query(SIGN_VY_OPS_READINESS_QUERY, {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'renewal_and_expiry_pack' }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    await expect(
      app.query(
        SIGN_VY_OPS_READINESS_QUERY,
        { expectedOwnerUserId: ownerB },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.query(
        SIGN_VY_OPS_READINESS_QUERY,
        { expectedOwnerUserId: null },
        { actor: browser(adminA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ROUTINE_OWNER_INELIGIBLE', status: 409 });
  });

  it('stages exactly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const eventsBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_event WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-idem-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'renewal_and_expiry_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(ownerA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'renewal_and_expiry_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(ownerA), orgId: orgA, idempotencyKey: idemKey },
    );

    expect(first.stagedTaskIds.length).toBe(1);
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

    const eventsAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_event WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    expect(eventsAfter).toBe(eventsBefore);
    expect(tokensAfter).toBe(tokensBefore);
  });

  it('stages a review task for beyond-horizon-only notice due with d91_plus bucket, then fails closed when sign app is disabled', async () => {
    const beyondOnly = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'renewal_and_expiry_pack', horizonDays: 30, stageTasks: true, language: 'en' },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(beyondOnly.pack.kind).toBe('renewal_and_expiry_pack');
    if (beyondOnly.pack.kind === 'renewal_and_expiry_pack') {
      expect(beyondOnly.pack.counts.upcomingRenewalsCount).toBe(0);
      expect(beyondOnly.pack.counts.overdueRenewalsCount).toBe(0);
      expect(beyondOnly.pack.counts.noticeWindowDueCount).toBe(1);
      expect(beyondOnly.pack.counts.noticeWindowBeyondHorizonCount).toBe(1);
      expect(beyondOnly.pack.alerts[0]?.dayBucket).toBe('d91_plus');
    }
    expect(beyondOnly.draftTasks.length).toBe(1);
    expect(beyondOnly.draftTasks[0]?.count).toBe(1);
    expect(beyondOnly.stagedTaskIds.length).toBe(1);

    await adminPool!.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor: browser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'post_seal_handoff_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
