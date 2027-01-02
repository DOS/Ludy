// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 46-4 sign.vy_ops.dispatch dossier_readiness_and_playbook_pack (#14247):
// - Reuses computeDossierReadiness, computeTaxAuditMatrix, and loadFreshPlaybookFindingsByEnvelope while
//   explicitly excluding hr_contract, meeting_minutes, retained_org_visible = false (even when ownerA is in
//   retained_reader_ids), stale playbook checks, and cross-org rows.
// - Verifies a private retained child acceptance (retained_org_visible = false) never grants acceptance credit
//   to its non-confidential parent contract.
// - Zero leaked envelope UUIDs, titles, signer names, counterparty names, tax codes, rule titles, quotes,
//   rationales, redlines, or secret amounts.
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

suite('sign.vy_ops.dispatch dossier_readiness_and_playbook_pack DB integration (#14247)', () => {
  const dbName = `ludy_sign_vy_dos_pb_14247_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    status: 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    sentAt: Date;
    completedAt?: Date | null;
    sealed?: boolean;
    parentEnvelopeId?: string | null;
    relationshipKind?: 'addendum' | 'termination' | 'revision' | null;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const isSealed = isCompleted && (opts.sealed ?? true);
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_file_id, sealed_sha256, parent_envelope_id, relationship_kind,
         retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18, $19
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
        isSealed ? 'sealed' : null,
        isSealed ? opts.file.id : null,
        isSealed ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
        opts.parentEnvelopeId ?? null,
        opts.relationshipKind ?? null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        opts.sentAt,
        isCompleted ? (opts.completedAt ?? new Date(opts.sentAt.getTime() + 4 * 3_600_000)) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  beforeAll(async () => {
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'dos-app-pw', ludy_worker: 'dos-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'dos-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'dos-worker-pw';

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
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'owner-a@dos-14247.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'admin-a@dos-14247.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'member-a@dos-14247.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'viewer-a@dos-14247.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'branch-a@dos-14247.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-dos-14247',
      subject: randomUUID(),
      email: 'owner-b@dos-14247.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy Dossier Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy Dossier Org B'));

    const branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HN Branch', 'branch', $2) RETURNING id`,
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

    const fileA = await seedPdfFile(orgA, ownerA, 'doc-a');
    const proofFileA = await seedPdfFile(orgA, ownerA, 'proof-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'doc-b');

    // Seed two active playbook rules for orgA.
    const ruleCritId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-RULE-CRITICAL-14247', 'SECRET-GUIDANCE-CRIT', 'critical', ARRAY['liability'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    const ruleWarnId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-RULE-WARN-14247', 'SECRET-GUIDANCE-WARN', 'warn', ARRAY['payment'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(ruleCritId, ruleWarnId, 'SECRET-RULE-CRITICAL-14247', 'SECRET-RULE-WARN-14247', 'SECRET-GUIDANCE-CRIT', 'SECRET-GUIDANCE-WARN');

    const sent5d = await seedVnTimestamp(-5, 8);
    const done5d = await seedVnTimestamp(-5, 14);
    const sent45d = await seedVnTimestamp(-45, 8);
    const done45d = await seedVnTimestamp(-45, 14);

    // 1. Completed sealed commercial contract (45d ago -> included in 90d, excluded from 30d)
    //    with deposit proof (bank_proof present), private child acceptance (must NOT count!).
    const envParent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-COMMERCIAL-PARENT-14247',
      status: 'completed',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: sent45d,
      completedAt: done45d,
      sealed: true,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, counterparty_tax_code, contract_value, currency, created_by
       ) VALUES ($1, $2, 'confirmed', 'SECRET-COUNTERPARTY-14247', '0109998881', 50000000, 'VND', $3)`,
      [orgA, envParent, ownerA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_deposit (
         org_id, envelope_id, amount, currency, memo_token, due_days,
         snapshot_frozen_at, snapshot_bank_code, snapshot_bank_name,
         snapshot_account_number, snapshot_account_holder,
         signer_proof_file_id, signer_proof_filename, signer_proof_sha256,
         created_by
       ) VALUES ($1, $2, 10000000, 'VND', 'CK-DOS14247', 5, $3, 'VCB', 'Vietcombank', '0123456789', 'CONG TY', $4, 'proof.pdf', $5, $6)`,
      [orgA, envParent, sent45d, proofFileA.id, proofFileA.sha256, ownerA],
    );
    // Fresh playbook check on envParent: 1 critical fail + 1 warn pass (pass must NOT count as risk).
    await adminPool.query(
      `INSERT INTO ludy_sign.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envParent,
        fileA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'SECRET-RULE-CRITICAL-14247',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'SECRET-PB-RATIONALE-14247',
            pageNumber: 1,
            quoteExcerpt: 'SECRET-PB-QUOTE-14247',
            suggestedRedline: 'SECRET-PB-REDLINE-14247',
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
          {
            ruleId: ruleWarnId,
            ruleTitle: 'SECRET-RULE-WARN-14247',
            severity: 'warn',
            verdict: 'pass',
            rationale: 'OK',
            pageNumber: null,
            quoteExcerpt: null,
            suggestedRedline: null,
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
        ]),
        ownerA,
      ],
    );
    // Private retained child acceptance must NEVER count toward parent's acceptance matrix!
    // envelope_retained_scope_check only allows non-NULL retained_* columns on completed meeting_minutes.
    const envPrivateChild = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Bien ban nghiem thu - SECRET-PRIVATE-CHILD-14247',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      parentEnvelopeId: envParent,
      relationshipKind: 'addendum',
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    secretTokens.push(
      envParent,
      envPrivateChild,
      'SECRET-COMMERCIAL-PARENT-14247',
      'SECRET-COUNTERPARTY-14247',
      '0109998881',
      'CK-DOS14247',
      'SECRET-PB-RATIONALE-14247',
      'SECRET-PB-QUOTE-14247',
      'SECRET-PB-REDLINE-14247',
      'SECRET-PRIVATE-CHILD-14247',
    );

    // 2. Sent (not yet completed) commercial envelope (5d ago -> in both 30d and 90d), with STALE playbook check.
    const envSent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-INFLIGHT-14247',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: sent5d,
      sealed: false,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envSent,
        'f'.repeat(64),
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'SECRET-RULE-CRITICAL-14247',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'STALE-CHECK-SHOULD-NOT-COUNT',
            pageNumber: 1,
            quoteExcerpt: null,
            suggestedRedline: null,
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
          {
            ruleId: ruleWarnId,
            ruleTitle: 'SECRET-RULE-WARN-14247',
            severity: 'warn',
            verdict: 'warn',
            rationale: 'STALE-CHECK-SHOULD-NOT-COUNT',
            pageNumber: 1,
            quoteExcerpt: null,
            suggestedRedline: null,
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
        ]),
        ownerA,
      ],
    );
    secretTokens.push(envSent, 'SECRET-INFLIGHT-14247', 'STALE-CHECK-SHOULD-NOT-COUNT');

    // 3. Confidential rows (must ALL be excluded).
    const envHr = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-14247',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
    });
    const envMin = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MIN-14247',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    const envCrossOrg = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-14247',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
    });
    secretTokens.push(
      envHr,
      envMin,
      envCrossOrg,
      'SECRET-HR-CONTRACT-14247',
      'SECRET-MEETING-MIN-14247',
      'SECRET-ORGB-14247',
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('aggregates 90-day tax audit dossier readiness & fresh Playbook risk counts with zero confidential leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toHaveLength(10);
    expect(readiness.supportedPacks).toContain('dossier_readiness_and_playbook_pack');

    // Omitted windowDays defaults to 90 for Pack #6 (quarterly tax audit).
    const res90 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res90.ai).toBe('off');
    expect(res90.autoSent).toBe(0);
    expect(res90.autoSigned).toBe(0);
    expect(res90.tokensMinted).toBe(0);
    expect(res90.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (res90.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res90.pack.windowDays).toBe(90);
      expect(res90.pack.dossier.scannedCount).toBe(2);
      expect(res90.pack.dossier.taxMatrixApplicableCount).toBe(2);
      expect(res90.pack.dossier.taxMatrixCompleteCount).toBe(0);
      // envParent: contract present, acceptance missing (private child excluded!), invoice missing, bank_proof present.
      // envSent: contract/acceptance/invoice/bank_proof all missing.
      expect(res90.pack.dossier.missingPieceCounts).toEqual({
        contract: 1,
        acceptance: 2,
        invoice: 2,
        bankProof: 1,
      });
      expect(res90.pack.dossier.issueCounts.notCompleted).toBe(1);
      expect(res90.pack.dossier.attentionAliases).toHaveLength(2);
      expect(res90.pack.dossier.attentionAliases[0]?.alias).toBe('S1');
      expect(res90.pack.dossier.attentionAliases[1]?.alias).toBe('S2');
      expect(res90.pack.playbook).toEqual({
        checkedFreshEnvelopesCount: 1,
        envelopesWithRiskFindingsCount: 1,
        riskFindingCounts: { critical: 1, warn: 0, info: 0 },
        failFindingCount: 1,
        warnFindingCount: 0,
        unknownFindingCount: 0,
        truncated: false,
      });
      expect(res90.pack.truncated).toBe(false);
    }

    const res30 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
        windowDays: 30,
        language: 'en',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    if (res30.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res30.pack.dossier.scannedCount).toBe(1);
      expect(res30.pack.playbook.checkedFreshEnvelopesCount).toBe(0);
    }

    const serialized = JSON.stringify({ res90, res30 });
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
          { kind: 'dossier_readiness_and_playbook_pack', windowDays: 90, language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'dossier_readiness_and_playbook_pack',
          expectedOwnerUserId: ownerB,
        },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'dossier_readiness_and_playbook_pack',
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'dossier_readiness_and_playbook_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-dos-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'dossier_readiness_and_playbook_pack', windowDays: 90, stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'dossier_readiness_and_playbook_pack', windowDays: 90, stageTasks: true, language: 'en', idempotencyKey: idemKey },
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
        { kind: 'dossier_readiness_and_playbook_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
