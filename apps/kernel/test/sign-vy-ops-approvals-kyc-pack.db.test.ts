// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 47-5 sign.vy_ops.dispatch approvals_redlines_and_kyc_pack (#14275):
// - Aggregates stalled internal approvals (ludy_sign.envelope_approval_step), open/resolved counterparty
//   clause redlines (ludy_sign.envelope_change_request), and KYC check statuses (ludy_sign.kyc_check
//   bound to current attachment fields) while explicitly excluding hr_contract, meeting_minutes, and
//   cross-org rows.
// - Verifies zero leaked envelope UUIDs, titles, approver IDs, decision notes, signer names, redline
//   clause excerpts/comments, CCCDs, MSTs, file IDs, or findings_json content.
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

suite('sign.vy_ops.dispatch approvals_redlines_and_kyc_pack DB integration (#14275)', () => {
  const dbName = `ludy_sign_vy_apk_14275_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedFile(
    targetOrgId: string,
    userId: string,
    tag: string,
    source: 'sign_document' | 'sign_attachment' = 'sign_document',
  ): Promise<SeededFile> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_kernel.file (
         org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
       ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, $6, $7)
       RETURNING id`,
      [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, source, userId],
    );
    return { id: res.rows[0]!.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'draft' | 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    sentAt?: Date | null;
    completedAt?: Date | null;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_file_id, sealed_sha256, retained_org_visible, retained_reader_ids,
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
        isCompleted ? opts.file.id : null,
        isCompleted ? randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64) : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        opts.sentAt ?? null,
        isCompleted ? (opts.completedAt ?? new Date()) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedSigner(
    targetOrgId: string,
    envelopeId: string,
    name: string,
    email: string,
  ): Promise<string> {
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.signer (org_id, envelope_id, name, email, role_label, routing_order, signer_role, status)
       VALUES ($1, $2, $3, $4, 'Counterparty', 1, 'signer', 'pending')
       RETURNING id`,
      [targetOrgId, envelopeId, name, email],
    );
    return res.rows[0]!.id;
  }

  async function seedAttachmentField(
    targetOrgId: string,
    envelopeId: string,
    signerId: string,
    file: SeededFile,
    label: string,
  ): Promise<string> {
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.field (
         org_id, envelope_id, signer_id, field_type, label, page_number,
         x_norm, y_norm, w_norm, h_norm, required,
         attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES (
         $1, $2, $3, 'attachment', $4, 1,
         0.1, 0.1, 0.2, 0.1, true,
         $5, 'kyc.pdf', 'application/pdf', 1024, $6
       )
       RETURNING id`,
      [targetOrgId, envelopeId, signerId, label, file.id, file.sha256],
    );
    return res.rows[0]!.id;
  }

  beforeAll(async () => {
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'apk-app-pw', ludy_worker: 'apk-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'apk-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'apk-worker-pw';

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
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'owner-a@apk-14275.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'admin-a@apk-14275.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'member-a@apk-14275.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'viewer-a@apk-14275.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'branch-a@apk-14275.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-apk-14275',
      subject: randomUUID(),
      email: 'owner-b@apk-14275.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy PreSend Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy PreSend Org B'));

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

    const fileA = await seedFile(orgA, ownerA, 'doc-a');
    const attMismatchA = await seedFile(orgA, ownerA, 'att-mismatch-a', 'sign_attachment');
    const attMatchedA = await seedFile(orgA, ownerA, 'att-matched-a', 'sign_attachment');
    const attStaleA = await seedFile(orgA, ownerA, 'att-stale-a', 'sign_attachment');
    const fileHrA = await seedFile(orgA, ownerA, 'hr-a');
    const attHrA = await seedFile(orgA, ownerA, 'att-hr-a', 'sign_attachment');
    const fileMinA = await seedFile(orgA, ownerA, 'min-a');
    const fileB = await seedFile(orgB, ownerB, 'doc-b');

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000);

    // 1. Draft envelope with stalled pending approval (>72h), 1 pending + 1 waiting step in round 1
    //    (plus a round 0 configured step that must NOT be counted).
    const envApprovalStalled = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-STALLED-APPROVAL-14275',
      status: 'draft',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_approval_step (org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at)
       VALUES ($1, $2, 0, 1, $3, 'configured', $5, $5),
              ($1, $2, 1, 1, $3, 'pending', $5, $5),
              ($1, $2, 1, 2, $4, 'waiting', $5, $5)`,
      [orgA, envApprovalStalled, memberA, adminA, hoursAgo(80)],
    );
    await adminPool.query(
      `UPDATE ludy_sign.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE id = $1`,
      [envApprovalStalled, 'a'.repeat(64), hoursAgo(80), ownerA],
    );

    // 2. Draft envelope with changes_requested approval.
    const envChangesReq = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-CHANGES-REQ-14275',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `UPDATE ludy_sign.envelope
       SET approval_status = 'changes_requested',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4,
           approval_decided_at = $5
       WHERE id = $1`,
      [envChangesReq, 'b'.repeat(64), hoursAgo(50), ownerA, hoursAgo(30)],
    );

    // 3. Sent envelope with 1 open redline, 1 addressed redline (10d ago -> in 30d & 90d),
    //    1 dismissed redline (45d ago -> excluded from 30d, included in 90d),
    //    1 current KYC mismatch, 1 stale replaced-attachment KYC mismatch (must NOT count),
    //    1 matched KYC (5d ago).
    const envActive = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ACTIVE-REDLINE-KYC-14275',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: daysAgo(5),
    });
    const signerActive = await seedSigner(
      orgA,
      envActive,
      'SECRET-SIGNER-NAME-14275',
      'secret-signer@example.test',
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_change_request (org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, resolved_at, updated_at)
       VALUES ($1, $2, $3, 1, 'SECRET-CLAUSE-EXCERPT-14275', 'SECRET-REDLINE-COMMENT-14275', 'open', $4, NULL, $4),
              ($1, $2, $3, 2, 'SECRET-OLD-CLAUSE', 'SECRET-OLD-COMMENT', 'addressed', $5, $5, $5),
              ($1, $2, $3, 3, 'SECRET-DISMISSED-CLAUSE', 'SECRET-DISMISSED-COMMENT', 'dismissed', $6, $6, $6)`,
      [orgA, envActive, signerActive, hoursAgo(36), daysAgo(10), daysAgo(45)],
    );
    const fieldMismatch = await seedAttachmentField(orgA, envActive, signerActive, attMismatchA, 'CCCD');
    const fieldMatched = await seedAttachmentField(orgA, envActive, signerActive, attMatchedA, 'DKKD');
    await adminPool.query(
      `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{"extractedTaxCodes":["0108887776"],"extractedNationalIds":["079099001234"],"manualNote":"SECRET-KYC-NOTE-14275"}'::jsonb, $6, $6),
              ($1, $2, $7, $8, $9, 'matched', 'manual', '{"manualNote":"SECRET-MATCHED-NOTE"}'::jsonb, $10, $10)`,
      [
        orgA,
        envActive,
        fieldMismatch,
        attMismatchA.id,
        attMismatchA.sha256,
        hoursAgo(10),
        fieldMatched,
        attMatchedA.id,
        attMatchedA.sha256,
        daysAgo(5),
      ],
    );
    // Replaced attachment on fieldMatched? No, add a 3rd field pointing at attMatchedA while kyc_check points at attStaleA.
    const fieldReplaced = await seedAttachmentField(orgA, envActive, signerActive, attMatchedA, 'POA');
    await adminPool.query(
      `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{}'::jsonb, $6, $6)`,
      [orgA, envActive, fieldReplaced, attStaleA.id, attStaleA.sha256, hoursAgo(2)],
    );

    // 4. Confidential HR contract with stalled approval, open redline, and KYC mismatch (MUST BE EXCLUDED).
    const envHr = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-14275',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    const signerHr = await seedSigner(orgA, envHr, 'SECRET-HR-SIGNER', 'hr@example.test');
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_approval_step (org_id, envelope_id, round, step_order, approver_user_id, status)
       VALUES ($1, $2, 1, 1, $3, 'pending')`,
      [orgA, envHr, memberA],
    );
    await adminPool.query(
      `UPDATE ludy_sign.envelope
       SET approval_status = 'pending', approval_round = 1, approval_content_hash = $2,
           approval_requested_at = $3, approval_requested_by = $4
       WHERE id = $1`,
      [envHr, 'd'.repeat(64), hoursAgo(120), ownerA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_change_request (org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status)
       VALUES ($1, $2, $3, 1, 'SECRET-HR-CLAUSE', 'SECRET-HR-COMMENT', 'open')`,
      [orgA, envHr, signerHr],
    );
    const fieldHr = await seedAttachmentField(orgA, envHr, signerHr, attHrA, 'CCCD HR');
    await adminPool.query(
      `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'manual', '{}'::jsonb)`,
      [orgA, envHr, fieldHr, attHrA.id, attHrA.sha256],
    );

    // 5. Confidential meeting minutes (completed, retained_org_visible = false) and cross-org envelope (EXCLUDED).
    const envMin = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MINUTES-14275',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: daysAgo(3),
      completedAt: daysAgo(2),
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    const envCrossOrg = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-14275',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileB,
    });
    await adminPool.query(
      `UPDATE ludy_sign.envelope
       SET approval_status = 'changes_requested', approval_round = 1, approval_content_hash = $2,
           approval_requested_at = $3, approval_requested_by = $4, approval_decided_at = $5
       WHERE id = $1`,
      [envCrossOrg, 'e'.repeat(64), hoursAgo(10), ownerB, hoursAgo(5)],
    );

    secretTokens.push(
      envApprovalStalled,
      envChangesReq,
      envActive,
      envHr,
      envMin,
      envCrossOrg,
      attMismatchA.id,
      attMatchedA.id,
      attStaleA.id,
      'SECRET-STALLED-APPROVAL-14275',
      'SECRET-CHANGES-REQ-14275',
      'SECRET-ACTIVE-REDLINE-KYC-14275',
      'SECRET-SIGNER-NAME-14275',
      'secret-signer@example.test',
      'SECRET-CLAUSE-EXCERPT-14275',
      'SECRET-REDLINE-COMMENT-14275',
      'SECRET-KYC-NOTE-14275',
      '0108887776',
      '079099001234',
      'SECRET-HR-CONTRACT-14275',
      'SECRET-HR-CLAUSE',
      'SECRET-MINUTES-14275',
      'SECRET-ORGB-14275',
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('aggregates stalled approvals, redlines, and current KYC checks with zero confidential/PII leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toHaveLength(10);
    expect(readiness.supportedPacks).toContain('approvals_redlines_and_kyc_pack');

    // Omitted windowDays defaults to 30 for Pack #7.
    const res30 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res30.ai).toBe('off');
    expect(res30.autoSent).toBe(0);
    expect(res30.autoSigned).toBe(0);
    expect(res30.tokensMinted).toBe(0);
    expect(res30.pack.kind).toBe('approvals_redlines_and_kyc_pack');
    if (res30.pack.kind === 'approvals_redlines_and_kyc_pack') {
      expect(res30.pack.windowDays).toBe(30);
      expect(res30.pack.approvals).toMatchObject({
        pendingEnvelopesCount: 1,
        changesRequestedEnvelopesCount: 1,
        pendingStepsCount: 1,
        waitingStepsCount: 1,
        stalledOver48hEnvelopesCount: 1,
        stalledOver72hEnvelopesCount: 1,
        truncated: false,
      });
      expect(res30.pack.redlines).toMatchObject({
        envelopesWithOpenRedlinesCount: 1,
        openRequestsCount: 1,
        addressedRequestsCount: 1,
        dismissedRequestsCount: 0,
        truncated: false,
      });
      expect(res30.pack.kyc).toEqual({
        envelopesWithOpenKycCount: 1,
        pendingChecksCount: 0,
        matchedChecksCount: 1,
        mismatchChecksCount: 1,
        needsReviewChecksCount: 0,
        truncated: false,
      });
      expect(res30.pack.attentionAliases).toHaveLength(3);
      expect(res30.pack.attentionAliases.map((a) => a.alias)).toEqual(['S1', 'S2', 'S3']);
      expect(res30.pack.attentionAliases[0]?.blockers).toEqual(['kyc_mismatch', 'redlines_open']);
      expect(res30.pack.attentionAliases[1]?.blockers).toEqual(['approval_changes_requested']);
      expect(res30.pack.attentionAliases[2]?.blockers).toEqual(['approval_pending_stalled']);
      expect(res30.pack.truncated).toBe(false);
    }

    const res90 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 90,
        language: 'en',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    if (res90.pack.kind === 'approvals_redlines_and_kyc_pack') {
      expect(res90.pack.windowDays).toBe(90);
      expect(res90.pack.redlines.addressedRequestsCount).toBe(1);
      expect(res90.pack.redlines.dismissedRequestsCount).toBe(1);
    }

    const serialized = JSON.stringify({ res30, res90 });
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain(ownerA);
    expect(serialized).not.toContain(memberA);
    expect(serialized).not.toContain(adminA);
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
          { kind: 'approvals_redlines_and_kyc_pack', windowDays: 30, language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'approvals_redlines_and_kyc_pack',
          expectedOwnerUserId: ownerB,
        },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        {
          kind: 'approvals_redlines_and_kyc_pack',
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'approvals_redlines_and_kyc_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-apk-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'approvals_redlines_and_kyc_pack', windowDays: 30, stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'approvals_redlines_and_kyc_pack', windowDays: 30, stageTasks: true, language: 'en', idempotencyKey: idemKey },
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
        { kind: 'approvals_redlines_and_kyc_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
