// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 57-2 Pack #7
// approvals_redlines_and_kyc_pack (#14275, #14530):
//   - Owner/admin gated non-confidential aggregates across stalled pre-send approvals
//     (envelope_approval_step), open/resolved counterparty clause redlines
//     (envelope_change_request), and current attachment-bound KYC checks (kyc_check).
//   - Strictly excludes hr_contract (draft pending/changes_requested, steps, open and
//     resolved redlines, open and matched KYC checks), meeting_minutes (draft with
//     approval/redline/KYC rows, plus completed with retained_org_visible false or true
//     even when ownerA and adminA are in retained_reader_ids), approval_round = 0,
//     replaced/mismatched-sha256 KYC checks, and cross-org rows.
//   - Confidential-only Org C seeded above SQL scan limits (501 hr_contract draft
//     pending approvals, 1002 open redlines, 1002 open KYC checks) plus completed
//     meeting_minutes emits strictly zero counts, null maxPendingHours/oldestOpenHours,
//     empty attentionAliases, truncated = false across every section, and zero staged
//     tasks.
//   - Bidirectional cross-org isolation between Org A and Org B, windowDays = 30 vs 90,
//     and AI-off determinism.
//   - Zero secret/PII/UUID leaks: envelope titles/UUIDs, signer names/emails/UUIDs,
//     approval decision notes, redline clause excerpts/comments, KYC findings_json
//     (CCCD/MST/manualNote), file/field/grant/org/actor UUIDs.
//   - RBAC fail-closed on both readiness and dispatch for cross-org caller
//     (403 NOT_A_MEMBER), member, viewer, branch-scoped member, company MCP, member
//     MCP, member_vy agent, cross-admin/cross-org expectedOwnerUserId (403 FORBIDDEN),
//     and null expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates strictly one generic zero-leak review task
//     idempotently with zero signing tokens minted and zero signing_event, approval,
//     redline, or kyc_check mutations.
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

suite('sign.vy_ops Pack #7 approvals_redlines_and_kyc_pack RBAC, confidentiality & zero-leak invariants (#14530)', () => {
  const dbName = `ludy_inv_sign_pack7_14530_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let envMinDraftA = '';

  const secretTokens: string[] = [];
  const orgBPrivateSecrets: string[] = [];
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

  function allActorAndOrgIds(): string[] {
    return [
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
    ];
  }

  function assertNoLeaks(serialized: string, extras: readonly string[] = []): void {
    for (const secret of [
      ...secretTokens,
      ...orgBPrivateSecrets,
      ...orgCOnlySecrets,
      ...allActorAndOrgIds(),
      ...extras,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  }

  async function seedFile(
    targetOrgId: string,
    userId: string,
    tag: string,
    source: 'sign_document' | 'sign_attachment' = 'sign_document',
  ): Promise<SeededFile> {
    const sha256 = randomSha256('a');
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('kernel')}.file (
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
    sourceId?: string | null;
    sentAt?: Date | null;
    completedAt?: Date | null;
    retainedOrgVisible?: boolean | null;
    retainedReaderIds?: readonly string[] | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.envelope (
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
        isMinutes ? (opts.sourceId ?? randomUUID()) : (opts.sourceId ?? null),
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? opts.file.id : null,
        isCompleted ? randomSha256('c') : null,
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
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, email, role_label, routing_order, signer_role, status
       ) VALUES ($1, $2, $3, $4, 'Counterparty', 1, 'signer', 'pending')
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
      `INSERT INTO ${ids.schema('sign')}.field (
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
      { ludy_app: 'inv-pack7-app-pw', ludy_worker: 'inv-pack7-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack7-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack7-worker-pw';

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
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'owner-a@inv-pack7.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'admin-a@inv-pack7.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'member-a@inv-pack7.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack7.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'branch-a@inv-pack7.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'owner-b@inv-pack7.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack7-14530',
      subject: randomUUID(),
      email: 'owner-c@inv-pack7.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack7 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack7 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack7 Org C'));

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

    const fileA = await seedFile(orgA, ownerA, 'inv-doc-a');
    const attMismatchA = await seedFile(orgA, ownerA, 'inv-att-mismatch-a', 'sign_attachment');
    const attNeedsReviewA = await seedFile(orgA, ownerA, 'inv-att-review-a', 'sign_attachment');
    const attPendingA = await seedFile(orgA, ownerA, 'inv-att-pending-a', 'sign_attachment');
    const attMatchedA = await seedFile(orgA, ownerA, 'inv-att-matched-a', 'sign_attachment');
    const attStaleA = await seedFile(orgA, ownerA, 'inv-att-stale-a', 'sign_attachment');
    const fileHrA = await seedFile(orgA, ownerA, 'inv-hr-a');
    const attHrA = await seedFile(orgA, ownerA, 'inv-att-hr-a', 'sign_attachment');
    const fileMinA = await seedFile(orgA, ownerA, 'inv-min-a');
    const attMinA = await seedFile(orgA, ownerA, 'inv-att-min-a', 'sign_attachment');
    const fileB = await seedFile(orgB, ownerB, 'inv-doc-b');
    const attB = await seedFile(orgB, ownerB, 'inv-att-b', 'sign_attachment');
    const fileHrC = await seedFile(orgC, ownerC, 'inv-hr-c');
    const attHrC = await seedFile(orgC, ownerC, 'inv-att-hr-c', 'sign_attachment');
    const fileMinC = await seedFile(orgC, ownerC, 'inv-min-c');
    const attMinC = await seedFile(orgC, ownerC, 'inv-att-min-c', 'sign_attachment');

    secretTokens.push(
      fileA.id,
      attMismatchA.id,
      attNeedsReviewA.id,
      attPendingA.id,
      attMatchedA.id,
      attStaleA.id,
      fileHrA.id,
      attHrA.id,
      fileMinA.id,
      attMinA.id,
    );
    orgBPrivateSecrets.push(fileB.id, attB.id);
    orgCOnlySecrets.push(fileHrC.id, attHrC.id, fileMinC.id, attMinC.id);

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000);

    // 1. Draft envelope with stalled pending approval (>72h), round 0 configured step (ignored),
    //    round 1 pending step (80h ago) and round 1 waiting step.
    const envApprovalStalled = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-STALLED-APPROVAL-14530',
      status: 'draft',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_approval_step (
         org_id, envelope_id, round, step_order, approver_user_id, status, decision_note, created_at, updated_at
       ) VALUES
         ($1, $2, 0, 1, $3, 'configured', 'SECRET-DECISION-NOTE-CFG-14530', $5, $5),
         ($1, $2, 1, 1, $3, 'pending', 'SECRET-DECISION-NOTE-PEND-14530', $5, $5),
         ($1, $2, 1, 2, $4, 'waiting', NULL, $5, $5)`,
      [orgA, envApprovalStalled, memberA, adminA, hoursAgo(80)],
    );
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE org_id = $1 AND id = $5`,
      [orgA, 'a'.repeat(64), hoursAgo(80), ownerA, envApprovalStalled],
    );

    // 2. Young pending approval (10h ago): counted in pendingEnvelopesCount/pendingStepsCount,
    //    NOT counted in stalledOver48h/stalledOver72h, NOT emitted in attentionAliases.
    const envApprovalYoung = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-YOUNG-APPROVAL-14530',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_approval_step (
         org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at
       ) VALUES ($1, $2, 1, 1, $3, 'pending', $4, $4)`,
      [orgA, envApprovalYoung, memberA, hoursAgo(10)],
    );
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE org_id = $1 AND id = $5`,
      [orgA, 'f'.repeat(64), hoursAgo(10), ownerA, envApprovalYoung],
    );

    // 3. Draft envelope with approval_status = 'pending' but approval_round = 0 (MUST be excluded).
    const envApprovalRoundZero = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ROUND0-APPROVAL-14530',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 0,
           approval_requested_at = $2,
           approval_requested_by = $3
       WHERE org_id = $1 AND id = $4`,
      [orgA, hoursAgo(90), ownerA, envApprovalRoundZero],
    );

    // 4. Draft envelope with changes_requested approval (30h ago -> bucket h24_48).
    const envChangesReq = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-CHANGES-REQ-14530',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
    });
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'changes_requested',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4,
           approval_decided_at = $5
       WHERE org_id = $1 AND id = $6`,
      [orgA, 'b'.repeat(64), hoursAgo(50), ownerA, hoursAgo(30), envChangesReq],
    );

    // 5. Active sent envelope with open/addressed/dismissed redlines and current/stale KYC checks.
    const envActive = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ACTIVE-REDLINE-KYC-14530',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: daysAgo(5),
    });
    const signerActive = await seedSigner(
      orgA,
      envActive,
      'SECRET-SIGNER-NAME-14530',
      'secret-signer-14530@example.test',
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, resolved_at, updated_at
       ) VALUES
         ($1, $2, $3, 1, 'SECRET-CLAUSE-EXCERPT-14530', 'SECRET-REDLINE-COMMENT-14530', 'open', $4, NULL, $4),
         ($1, $2, $3, 2, 'SECRET-ADDRESSED-CLAUSE-14530', 'SECRET-ADDRESSED-COMMENT-14530', 'addressed', $5, $5, $5),
         ($1, $2, $3, 3, 'SECRET-DISMISSED-CLAUSE-14530', 'SECRET-DISMISSED-COMMENT-14530', 'dismissed', $6, $6, $6)`,
      [orgA, envActive, signerActive, hoursAgo(36), daysAgo(10), daysAgo(45)],
    );
    const fieldMismatch = await seedAttachmentField(orgA, envActive, signerActive, attMismatchA, 'CCCD');
    const fieldNeedsReview = await seedAttachmentField(orgA, envActive, signerActive, attNeedsReviewA, 'BLD');
    const fieldPending = await seedAttachmentField(orgA, envActive, signerActive, attPendingA, 'GCN');
    const fieldMatched = await seedAttachmentField(orgA, envActive, signerActive, attMatchedA, 'DKKD');
    const fieldReplacedFile = await seedAttachmentField(orgA, envActive, signerActive, attMatchedA, 'POA');
    const fieldReplacedSha = await seedAttachmentField(orgA, envActive, signerActive, attNeedsReviewA, 'POA-SHA');

    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES
         ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{"extractedTaxCodes":["0108887776"],"extractedNationalIds":["079099001234"],"manualNote":"SECRET-KYC-NOTE-14530"}'::jsonb, $6, $6),
         ($1, $2, $7, $8, $9, 'needs_review', 'deterministic', '{"manualNote":"SECRET-KYC-REVIEW-14530"}'::jsonb, $10, $10),
         ($1, $2, $11, $12, $13, 'pending', 'deterministic', '{"manualNote":"SECRET-KYC-PENDING-14530"}'::jsonb, $14, $14),
         ($1, $2, $15, $16, $17, 'matched', 'manual', '{"manualNote":"SECRET-KYC-MATCHED-14530"}'::jsonb, $18, $18),
         ($1, $2, $19, $20, $21, 'mismatch', 'deterministic', '{"manualNote":"SECRET-KYC-STALE-FILE-14530"}'::jsonb, $22, $22),
         ($1, $2, $23, $24, $25, 'mismatch', 'deterministic', '{"manualNote":"SECRET-KYC-STALE-SHA-14530"}'::jsonb, $22, $22)`,
      [
        orgA,
        envActive,
        fieldMismatch,
        attMismatchA.id,
        attMismatchA.sha256,
        hoursAgo(10),
        fieldNeedsReview,
        attNeedsReviewA.id,
        attNeedsReviewA.sha256,
        hoursAgo(12),
        fieldPending,
        attPendingA.id,
        attPendingA.sha256,
        hoursAgo(14),
        fieldMatched,
        attMatchedA.id,
        attMatchedA.sha256,
        daysAgo(5),
        fieldReplacedFile,
        attStaleA.id,
        attStaleA.sha256,
        hoursAgo(2),
        fieldReplacedSha,
        attNeedsReviewA.id,
        randomSha256('e'),
      ],
    );

    // 6. Confidential hr_contract drafts with approvals, steps, open/resolved redlines, and KYC checks.
    const envHrPending = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-PENDING-14530',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    const signerHr = await seedSigner(orgA, envHrPending, 'SECRET-HR-SIGNER-14530', 'hr-signer-14530@example.test');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_approval_step (
         org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at
       ) VALUES
         ($1, $2, 1, 1, $3, 'pending', $5, $5),
         ($1, $2, 1, 2, $4, 'waiting', $5, $5)`,
      [orgA, envHrPending, memberA, adminA, hoursAgo(120)],
    );
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE org_id = $1 AND id = $5`,
      [orgA, 'd'.repeat(64), hoursAgo(120), ownerA, envHrPending],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, resolved_at, updated_at
       ) VALUES
         ($1, $2, $3, 1, 'SECRET-HR-CLAUSE-14530', 'SECRET-HR-COMMENT-14530', 'open', $4, NULL, $4),
         ($1, $2, $3, 2, 'hr-addr-clause-14530', 'hr-addr-comment-14530', 'addressed', $5, $5, $5),
         ($1, $2, $3, 3, 'hr-dism-clause-14530', 'hr-dism-comment-14530', 'dismissed', $5, $5, $5)`,
      [orgA, envHrPending, signerHr, hoursAgo(120), daysAgo(5)],
    );
    const fieldHrMismatch = await seedAttachmentField(orgA, envHrPending, signerHr, attHrA, 'CCCD HR M');
    const fieldHrReview = await seedAttachmentField(orgA, envHrPending, signerHr, attHrA, 'CCCD HR R');
    const fieldHrPending = await seedAttachmentField(orgA, envHrPending, signerHr, attHrA, 'CCCD HR P');
    const fieldHrMatched = await seedAttachmentField(orgA, envHrPending, signerHr, attHrA, 'CCCD HR OK');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES
         ($1, $2, $3, $4, $5, 'mismatch', 'manual', '{"manualNote":"SECRET-HR-KYC-14530"}'::jsonb, $6, $6),
         ($1, $2, $7, $4, $5, 'needs_review', 'manual', '{}'::jsonb, $6, $6),
         ($1, $2, $8, $4, $5, 'pending', 'manual', '{}'::jsonb, $6, $6),
         ($1, $2, $9, $4, $5, 'matched', 'manual', '{}'::jsonb, $10, $10)`,
      [
        orgA,
        envHrPending,
        fieldHrMismatch,
        attHrA.id,
        attHrA.sha256,
        hoursAgo(120),
        fieldHrReview,
        fieldHrPending,
        fieldHrMatched,
        daysAgo(5),
      ],
    );

    const envHrChanges = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CHANGES-14530',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'changes_requested',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4,
           approval_decided_at = $5
       WHERE org_id = $1 AND id = $6`,
      [orgA, '1'.repeat(64), hoursAgo(90), ownerA, hoursAgo(70), envHrChanges],
    );

    // 7. Confidential meeting_minutes envelopes: draft (backed by a real org-visible
    //    meeting with published minutes so RLS lets ownerA/adminA read it and Pack #7's
    //    own source_kind filter must exclude it), completed retained_org_visible = false
    //    (with ownerA & adminA in retained_reader_ids), and completed retained_org_visible = true.
    const meetingDraftIdA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('meetings')}.meeting (
           org_id, recorder_user_id, visibility, title, language, status,
           consent_method, consent_confirmed_by, audio_retention_date, text_retention_date
         ) VALUES (
           $1, $2, 'org', 'SECRET-MIN-MEETING-14530', 'vi', 'completed',
           'told_at_start', $2,
           (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30,
           (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30
         )
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ${ids.schema('meetings')}.meeting_reader (org_id, meeting_id, user_id)
       VALUES ($1, $2, $3), ($1, $2, $4)`,
      [orgA, meetingDraftIdA, ownerA, adminA],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('meetings')}.meeting_result (
         org_id, meeting_id, summary, decisions, feature, stage
       ) VALUES ($1, $2, 'SECRET-MIN-SUMMARY-14530', '[]'::jsonb, 'manual', 'published')`,
      [orgA, meetingDraftIdA],
    );
    const envMinDraft = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MIN-DRAFT-14530',
      status: 'draft',
      sourceKind: 'meeting_minutes',
      sourceId: meetingDraftIdA,
      file: fileMinA,
    });
    envMinDraftA = envMinDraft;
    const signerMinDraft = await seedSigner(orgA, envMinDraft, 'SECRET-MIN-SIGNER-14530', 'min-signer-14530@example.test');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_approval_step (
         org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at
       ) VALUES ($1, $2, 1, 1, $3, 'pending', $4, $4)`,
      [orgA, envMinDraft, memberA, hoursAgo(120)],
    );
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE org_id = $1 AND id = $5`,
      [orgA, '2'.repeat(64), hoursAgo(120), ownerA, envMinDraft],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 1, 'SECRET-MIN-CLAUSE-14530', 'SECRET-MIN-COMMENT-14530', 'open', $4, $4)`,
      [orgA, envMinDraft, signerMinDraft, hoursAgo(120)],
    );
    const fieldMinDraft = await seedAttachmentField(orgA, envMinDraft, signerMinDraft, attMinA, 'MIN KYC');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'mismatch', 'manual', '{"manualNote":"SECRET-MIN-KYC-14530"}'::jsonb, $6, $6)`,
      [orgA, envMinDraft, fieldMinDraft, attMinA.id, attMinA.sha256, hoursAgo(120)],
    );

    const envMinPriv = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MIN-PRIV-14530',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: daysAgo(6),
      completedAt: daysAgo(5),
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
    });
    const signerMinPriv = await seedSigner(orgA, envMinPriv, 'SECRET-MIN-PRIV-SIGNER-14530', 'min-priv-14530@example.test');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, resolved_at, updated_at
       ) VALUES
         ($1, $2, $3, 1, 'min-priv-addr-14530', 'min-priv-comment1-14530', 'addressed', $4, $4, $4),
         ($1, $2, $3, 2, 'min-priv-dism-14530', 'min-priv-comment2-14530', 'dismissed', $4, $4, $4)`,
      [orgA, envMinPriv, signerMinPriv, daysAgo(5)],
    );
    const fieldMinPriv = await seedAttachmentField(orgA, envMinPriv, signerMinPriv, attMinA, 'MIN PRIV KYC');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'matched', 'manual', '{}'::jsonb, $6, $6)`,
      [orgA, envMinPriv, fieldMinPriv, attMinA.id, attMinA.sha256, daysAgo(5)],
    );

    const envMinPub = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MIN-PUB-14530',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      sentAt: daysAgo(6),
      completedAt: daysAgo(5),
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
    });
    const signerMinPub = await seedSigner(orgA, envMinPub, 'SECRET-MIN-PUB-SIGNER-14530', 'min-pub-14530@example.test');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, resolved_at, updated_at
       ) VALUES
         ($1, $2, $3, 1, 'min-pub-addr-14530', 'min-pub-comment1-14530', 'addressed', $4, $4, $4),
         ($1, $2, $3, 2, 'min-pub-dism-14530', 'min-pub-comment2-14530', 'dismissed', $4, $4, $4)`,
      [orgA, envMinPub, signerMinPub, daysAgo(5)],
    );
    const fieldMinPub = await seedAttachmentField(orgA, envMinPub, signerMinPub, attMinA, 'MIN PUB KYC');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'matched', 'manual', '{}'::jsonb, $6, $6)`,
      [orgA, envMinPub, fieldMinPub, attMinA.id, attMinA.sha256, daysAgo(5)],
    );

    secretTokens.push(
      envApprovalStalled,
      envApprovalYoung,
      envApprovalRoundZero,
      envChangesReq,
      envActive,
      envHrPending,
      envHrChanges,
      envMinDraft,
      envMinPriv,
      envMinPub,
      signerActive,
      signerHr,
      signerMinDraft,
      signerMinPriv,
      signerMinPub,
      fieldMismatch,
      fieldNeedsReview,
      fieldPending,
      fieldMatched,
      fieldReplacedFile,
      fieldReplacedSha,
      fieldHrMismatch,
      fieldHrReview,
      fieldHrPending,
      fieldHrMatched,
      fieldMinDraft,
      fieldMinPriv,
      fieldMinPub,
      branchEntityA,
      meetingDraftIdA,
      'SECRET-MIN-MEETING-14530',
      'SECRET-MIN-SUMMARY-14530',
      'SECRET-STALLED-APPROVAL-14530',
      'SECRET-DECISION-NOTE-CFG-14530',
      'SECRET-DECISION-NOTE-PEND-14530',
      'SECRET-YOUNG-APPROVAL-14530',
      'SECRET-ROUND0-APPROVAL-14530',
      'SECRET-CHANGES-REQ-14530',
      'SECRET-ACTIVE-REDLINE-KYC-14530',
      'SECRET-SIGNER-NAME-14530',
      'secret-signer-14530@example.test',
      'SECRET-CLAUSE-EXCERPT-14530',
      'SECRET-REDLINE-COMMENT-14530',
      'SECRET-ADDRESSED-CLAUSE-14530',
      'SECRET-ADDRESSED-COMMENT-14530',
      'SECRET-DISMISSED-CLAUSE-14530',
      'SECRET-DISMISSED-COMMENT-14530',
      '0108887776',
      '079099001234',
      'SECRET-KYC-NOTE-14530',
      'SECRET-KYC-REVIEW-14530',
      'SECRET-KYC-PENDING-14530',
      'SECRET-KYC-MATCHED-14530',
      'SECRET-KYC-STALE-FILE-14530',
      'SECRET-KYC-STALE-SHA-14530',
      'SECRET-HR-PENDING-14530',
      'SECRET-HR-SIGNER-14530',
      'hr-signer-14530@example.test',
      'SECRET-HR-CLAUSE-14530',
      'SECRET-HR-COMMENT-14530',
      'hr-addr-clause-14530',
      'hr-addr-comment-14530',
      'hr-dism-clause-14530',
      'hr-dism-comment-14530',
      'SECRET-HR-KYC-14530',
      'SECRET-HR-CHANGES-14530',
      'SECRET-MIN-DRAFT-14530',
      'SECRET-MIN-SIGNER-14530',
      'min-signer-14530@example.test',
      'SECRET-MIN-CLAUSE-14530',
      'SECRET-MIN-COMMENT-14530',
      'SECRET-MIN-KYC-14530',
      'SECRET-MIN-PRIV-14530',
      'SECRET-MIN-PRIV-SIGNER-14530',
      'min-priv-14530@example.test',
      'min-priv-addr-14530',
      'min-priv-comment1-14530',
      'min-priv-dism-14530',
      'min-priv-comment2-14530',
      'SECRET-MIN-PUB-14530',
      'SECRET-MIN-PUB-SIGNER-14530',
      'min-pub-14530@example.test',
      'min-pub-addr-14530',
      'min-pub-comment1-14530',
      'min-pub-dism-14530',
      'min-pub-comment2-14530',
    );

    // Org B: distinct non-confidential rows for bidirectional cross-org isolation.
    const envOrgBChanges = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-CHANGES-14530',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileB,
    });
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'changes_requested',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4,
           approval_decided_at = $5
       WHERE org_id = $1 AND id = $6`,
      [orgB, '3'.repeat(64), hoursAgo(10), ownerB, hoursAgo(5), envOrgBChanges],
    );

    const envOrgBActive = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-ACTIVE-14530',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileB,
      sentAt: daysAgo(2),
    });
    const signerOrgB = await seedSigner(orgB, envOrgBActive, 'SECRET-ORGB-SIGNER-14530', 'orgb-signer-14530@example.test');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 1, 'SECRET-ORGB-CLAUSE-14530', 'SECRET-ORGB-COMMENT-14530', 'open', $4, $4)`,
      [orgB, envOrgBActive, signerOrgB, hoursAgo(2)],
    );
    const fieldOrgB = await seedAttachmentField(orgB, envOrgBActive, signerOrgB, attB, 'ORGB KYC');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'pending', 'manual', '{"manualNote":"SECRET-ORGB-KYC-14530"}'::jsonb, $6, $6)`,
      [orgB, envOrgBActive, fieldOrgB, attB.id, attB.sha256, hoursAgo(1)],
    );
    orgBPrivateSecrets.push(
      envOrgBChanges,
      envOrgBActive,
      signerOrgB,
      fieldOrgB,
      'SECRET-ORGB-CHANGES-14530',
      'SECRET-ORGB-ACTIVE-14530',
      'SECRET-ORGB-SIGNER-14530',
      'orgb-signer-14530@example.test',
      'SECRET-ORGB-CLAUSE-14530',
      'SECRET-ORGB-COMMENT-14530',
      'SECRET-ORGB-KYC-14530',
    );

    // Org C: confidential-only org exceeding SQL scan limits (APPROVAL_SCAN_LIMIT=500,
    // REDLINE_SCAN_LIMIT=1000, KYC_SCAN_LIMIT=1000). A dropped SQL-level confidentiality filter
    // would leak truncated: true even if JS filtering stayed intact.
    const orgCHrEnvs = await adminPool.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.envelope (
         org_id, title, status, routing_mode, source_kind, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, created_by
       )
       SELECT
         $1, 'SECRET-ORGC-HR-BULK-' || gs::text, 'draft', 'sequential', 'hr_contract', $2,
         $3, $4, $5, 'passed', $6
       FROM pg_catalog.generate_series(1, 501) AS gs
       RETURNING id`,
      [orgC, fileHrC.id, fileHrC.storageKey, fileHrC.generation, fileHrC.sha256, ownerC],
    );
    await adminPool.query(
      `UPDATE ${ids.schema('sign')}.envelope
       SET approval_status = 'pending',
           approval_round = 1,
           approval_content_hash = $2,
           approval_requested_at = $3,
           approval_requested_by = $4
       WHERE org_id = $1 AND source_kind = 'hr_contract' AND status = 'draft'`,
      [orgC, '4'.repeat(64), hoursAgo(120), ownerC],
    );

    const orgCHrIds = orgCHrEnvs.rows.map((r) => r.id);
    const orgCSigners = await adminPool.query<{ id: string; envelope_id: string }>(
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, email, role_label, routing_order, signer_role, status
       )
       SELECT $1, env_id, 'SECRET-ORGC-SIGNER-14530', 'orgc@example.test', 'Employee', 1, 'signer', 'pending'
       FROM pg_catalog.unnest($2::uuid[]) AS env_id
       RETURNING id, envelope_id`,
      [orgC, orgCHrIds],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_change_request (
         org_id, envelope_id, signer_id, page_number, clause_excerpt, comment, status, created_at, updated_at
       )
       SELECT $1, s.envelope_id, s.id, gs, 'SECRET-ORGC-CLAUSE-14530', 'SECRET-ORGC-COMMENT-14530', 'open', $2, $2
       FROM ${ids.schema('sign')}.signer s
       CROSS JOIN pg_catalog.generate_series(1, 2) AS gs
       WHERE s.org_id = $1`,
      [orgC, hoursAgo(120)],
    );
    const orgCFields = await adminPool.query<{ id: string; envelope_id: string }>(
      `INSERT INTO ${ids.schema('sign')}.field (
         org_id, envelope_id, signer_id, field_type, label, page_number,
         x_norm, y_norm, w_norm, h_norm, required,
         attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       )
       SELECT
         $1, s.envelope_id, s.id, 'attachment', 'CCCD-' || gs::text, 1,
         0.1, 0.1, 0.2, 0.1, true,
         $2, 'kyc.pdf', 'application/pdf', 1024, $3
       FROM ${ids.schema('sign')}.signer s
       CROSS JOIN pg_catalog.generate_series(1, 2) AS gs
       WHERE s.org_id = $1
       RETURNING id, envelope_id`,
      [orgC, attHrC.id, attHrC.sha256],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       )
       SELECT
         $1, f.envelope_id, f.id, $2, $3, 'mismatch', 'manual', '{}'::jsonb, $4, $4
       FROM ${ids.schema('sign')}.field f
       WHERE f.org_id = $1
         AND f.id = ANY($5::uuid[])`,
      [
        orgC,
        attHrC.id,
        attHrC.sha256,
        hoursAgo(120),
        orgCFields.rows.map((r) => r.id),
      ],
    );

    const orgCMinPriv = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PRIV-14530',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      sentAt: daysAgo(4),
      completedAt: daysAgo(3),
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
    });
    const orgCMinPub = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PUB-14530',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      sentAt: daysAgo(4),
      completedAt: daysAgo(3),
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
    });
    const orgCSignerMin = await seedSigner(orgC, orgCMinPriv, 'SECRET-ORGC-MIN-SIGNER-14530', 'orgc-min@example.test');
    const orgCFieldMin = await seedAttachmentField(orgC, orgCMinPriv, orgCSignerMin, attMinC, 'MIN KYC');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'matched', 'manual', '{}'::jsonb, $6, $6)`,
      [orgC, orgCMinPriv, orgCFieldMin, attMinC.id, attMinC.sha256, daysAgo(2)],
    );

    orgCOnlySecrets.push(
      orgCHrIds[0]!,
      orgCSigners.rows[0]!.id,
      orgCFields.rows[0]!.id,
      orgCSignerMin,
      orgCFieldMin,
      orgCMinPriv,
      orgCMinPub,
      'SECRET-ORGC-HR-BULK-',
      'SECRET-ORGC-SIGNER-14530',
      'SECRET-ORGC-CLAUSE-14530',
      'SECRET-ORGC-COMMENT-14530',
      'orgc@example.test',
      'SECRET-ORGC-MIN-PRIV-14530',
      'SECRET-ORGC-MIN-PUB-14530',
      'SECRET-ORGC-MIN-SIGNER-14530',
      'orgc-min@example.test',
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('aggregates non-confidential approvals, redlines, and current KYC checks with AI-off determinism and zero leaks', async () => {
    // Confirm the confidential draft meeting_minutes envelope is RLS-visible to ownerA,
    // proving Pack #7 excludes it via its own source_kind filter rather than RLS alone.
    const visibleMinDraft = await app.query<{ envelope: { id: string } }>(
      'sign.envelope.get',
      { envelopeId: envMinDraftA },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(visibleMinDraft.envelope.id).toBe(envMinDraftA);

    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('approvals_redlines_and_kyc_pack');

    // Omitted windowDays defaults to 30 for Pack #7.
    const res30First = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    const res30Second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 30,
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );

    expect(res30First.ai).toBe('off');
    expect(res30First.requiresHumanApproval).toBe(true);
    expect(res30First.autoSent).toBe(0);
    expect(res30First.autoSigned).toBe(0);
    expect(res30First.tokensMinted).toBe(0);
    expect(res30First.pack).toEqual(res30Second.pack);
    expect(res30First.draftTasks).toEqual(res30Second.draftTasks);
    expect(res30First.draftTasks.map((t) => ({ key: t.key, priority: t.priority, count: t.count }))).toEqual([
      { key: 'sign.approvals_review', priority: 'high', count: 2 },
      { key: 'sign.redlines_review', priority: 'medium', count: 1 },
      { key: 'sign.kyc_checks_review', priority: 'high', count: 3 },
    ]);
    expect(res30First.pack.kind).toBe('approvals_redlines_and_kyc_pack');

    if (res30First.pack.kind === 'approvals_redlines_and_kyc_pack') {
      expect(res30First.pack.windowDays).toBe(30);
      expect(res30First.pack.approvals).toMatchObject({
        pendingEnvelopesCount: 2,
        changesRequestedEnvelopesCount: 1,
        pendingStepsCount: 2,
        waitingStepsCount: 1,
        stalledOver48hEnvelopesCount: 1,
        stalledOver72hEnvelopesCount: 1,
        truncated: false,
      });
      expect(res30First.pack.approvals.maxPendingHours).not.toBeNull();
      expect(res30First.pack.approvals.maxPendingHours!).toBeGreaterThanOrEqual(80);
      expect(res30First.pack.approvals.maxPendingHours!).toBeLessThan(100);

      expect(res30First.pack.redlines).toMatchObject({
        envelopesWithOpenRedlinesCount: 1,
        openRequestsCount: 1,
        addressedRequestsCount: 1,
        dismissedRequestsCount: 0,
        truncated: false,
      });
      expect(res30First.pack.redlines.oldestOpenHours).not.toBeNull();
      expect(res30First.pack.redlines.oldestOpenHours!).toBeGreaterThanOrEqual(36);
      expect(res30First.pack.redlines.oldestOpenHours!).toBeLessThan(48);

      expect(res30First.pack.kyc).toEqual({
        envelopesWithOpenKycCount: 1,
        pendingChecksCount: 1,
        matchedChecksCount: 1,
        mismatchChecksCount: 1,
        needsReviewChecksCount: 1,
        truncated: false,
      });
      expect(res30First.pack.attentionAliases).toEqual([
        {
          alias: 'S1',
          blockers: ['kyc_mismatch', 'redlines_open', 'kyc_needs_review', 'kyc_pending'],
          ageBucket: 'h24_48',
        },
        {
          alias: 'S2',
          blockers: ['approval_changes_requested'],
          ageBucket: 'h24_48',
        },
        {
          alias: 'S3',
          blockers: ['approval_pending_stalled'],
          ageBucket: 'd3_7',
        },
      ]);
      expect(res30First.pack.truncated).toBe(false);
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
    expect(res90.ai).toBe('off');
    expect(res90.pack.kind).toBe('approvals_redlines_and_kyc_pack');
    if (res90.pack.kind === 'approvals_redlines_and_kyc_pack') {
      expect(res90.pack.windowDays).toBe(90);
      expect(res90.pack.approvals.pendingEnvelopesCount).toBe(2);
      expect(res90.pack.approvals.changesRequestedEnvelopesCount).toBe(1);
      expect(res90.pack.redlines.addressedRequestsCount).toBe(1);
      expect(res90.pack.redlines.dismissedRequestsCount).toBe(1);
      expect(res90.pack.kyc.matchedChecksCount).toBe(1);
      expect(res90.pack.truncated).toBe(false);
    }

    assertNoLeaks(JSON.stringify({ readiness, res30First, res90 }));
  });

  it('emits strictly zero counts, truncated = false, and stages zero tasks for confidential-only Org C', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 90,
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

    expect(res.pack).toEqual({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 90,
      approvals: {
        pendingEnvelopesCount: 0,
        changesRequestedEnvelopesCount: 0,
        pendingStepsCount: 0,
        waitingStepsCount: 0,
        stalledOver48hEnvelopesCount: 0,
        stalledOver72hEnvelopesCount: 0,
        maxPendingHours: null,
        truncated: false,
      },
      redlines: {
        envelopesWithOpenRedlinesCount: 0,
        openRequestsCount: 0,
        addressedRequestsCount: 0,
        dismissedRequestsCount: 0,
        oldestOpenHours: null,
        truncated: false,
      },
      kyc: {
        envelopesWithOpenKycCount: 0,
        pendingChecksCount: 0,
        matchedChecksCount: 0,
        mismatchChecksCount: 0,
        needsReviewChecksCount: 0,
        truncated: false,
      },
      attentionAliases: [],
      truncated: false,
    });

    assertNoLeaks(JSON.stringify(res));
  });

  it('isolates Org B bidirectionally from Org A and Org C', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 90,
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

    expect(res.pack.kind).toBe('approvals_redlines_and_kyc_pack');
    if (res.pack.kind === 'approvals_redlines_and_kyc_pack') {
      expect(res.pack.approvals).toEqual({
        pendingEnvelopesCount: 0,
        changesRequestedEnvelopesCount: 1,
        pendingStepsCount: 0,
        waitingStepsCount: 0,
        stalledOver48hEnvelopesCount: 0,
        stalledOver72hEnvelopesCount: 0,
        maxPendingHours: null,
        truncated: false,
      });
      expect(res.pack.redlines).toMatchObject({
        envelopesWithOpenRedlinesCount: 1,
        openRequestsCount: 1,
        addressedRequestsCount: 0,
        dismissedRequestsCount: 0,
        truncated: false,
      });
      expect(res.pack.redlines.oldestOpenHours).not.toBeNull();
      expect(res.pack.redlines.oldestOpenHours!).toBeGreaterThanOrEqual(2);
      expect(res.pack.redlines.oldestOpenHours!).toBeLessThan(12);
      expect(res.pack.kyc).toEqual({
        envelopesWithOpenKycCount: 1,
        pendingChecksCount: 1,
        matchedChecksCount: 0,
        mismatchChecksCount: 0,
        needsReviewChecksCount: 0,
        truncated: false,
      });
      expect(res.pack.attentionAliases).toEqual([
        {
          alias: 'S1',
          blockers: ['approval_changes_requested'],
          ageBucket: 'lt_24h',
        },
        {
          alias: 'S2',
          blockers: ['redlines_open', 'kyc_pending'],
          ageBucket: 'lt_24h',
        },
      ]);
      expect(res.pack.truncated).toBe(false);
    }

    assertNoLeaks(JSON.stringify(res));
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'approvals_redlines_and_kyc_pack', windowDays: 30, language: 'en' },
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
          { kind: 'approvals_redlines_and_kyc_pack', windowDays: 30, language: 'en' },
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
          { kind: 'approvals_redlines_and_kyc_pack', expectedOwnerUserId: mismatchedOwner },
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
        { kind: 'approvals_redlines_and_kyc_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'approvals_redlines_and_kyc_pack' }),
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
    const envelopesBefore = (
      await adminPool!.query<{
        id: string;
        status: string;
        approval_status: string;
        approval_round: number;
        approval_content_hash: string | null;
        approval_requested_at: Date | null;
        approval_requested_by: string | null;
        approval_decided_at: Date | null;
        sent_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, status, approval_status, approval_round, approval_content_hash,
                approval_requested_at, approval_requested_by, approval_decided_at,
                sent_at, updated_at
         FROM ${ids.schema('sign')}.envelope
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const stepsBefore = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope_approval_step WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const redlinesBefore = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope_change_request WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const kycBefore = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.kyc_check WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack7-${randomUUID().slice(0, 12)}`;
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

    expect(first.ai).toBe('off');
    expect(first.autoSent).toBe(0);
    expect(first.autoSigned).toBe(0);
    expect(first.tokensMinted).toBe(0);
    assertNoLeaks(JSON.stringify(first));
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
    assertNoLeaks(JSON.stringify(taskRow));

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
    const envelopesAfter = (
      await adminPool!.query<{
        id: string;
        status: string;
        approval_status: string;
        approval_round: number;
        approval_content_hash: string | null;
        approval_requested_at: Date | null;
        approval_requested_by: string | null;
        approval_decided_at: Date | null;
        sent_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT id, status, approval_status, approval_round, approval_content_hash,
                approval_requested_at, approval_requested_by, approval_decided_at,
                sent_at, updated_at
         FROM ${ids.schema('sign')}.envelope
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const stepsAfter = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope_approval_step WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const redlinesAfter = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope_change_request WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const kycAfter = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.kyc_check WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(envelopesAfter).toEqual(envelopesBefore);
    expect(stepsAfter).toEqual(stepsBefore);
    expect(redlinesAfter).toEqual(redlinesBefore);
    expect(kycAfter).toEqual(kycBefore);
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
        { kind: 'approvals_redlines_and_kyc_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
