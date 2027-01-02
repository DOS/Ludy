// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 57-1 Pack #6
// dossier_readiness_and_playbook_pack (#14247, #14529):
//   - Owner/admin gated non-confidential aggregates across 90d/30d tax-audit dossier
//     readiness, 4-piece tax audit matrix, and fresh Playbook risk counts.
//   - Strictly excludes hr_contract, meeting_minutes (retained_org_visible false or true,
//     even when ownerA and adminA are in retained_reader_ids), private retained child
//     acceptance addenda (must never grant acceptance credit to a non-confidential parent),
//     stale Playbook checks (mismatched source_sha256 or rule set), and cross-org rows.
//   - Verifies unreadable-file gating via ludy_sign.can_read_sign_file(uuid) even for
//     owner/admin callers: a commercial envelope whose source/sealed core file, deposit
//     proof file, or KYC attachment file is shared with an inaccessible private
//     meeting_minutes envelope (created by memberA with retained_reader_ids = [memberA])
//     marks coreEvidenceRestricted = 1, loses contract and bankProof credit, and drops
//     the unreadable KYC mismatch check.
//   - Confidential-only Org C (including 501 extra hr_contract rows past
//     DOSSIER_SCAN_LIMIT = 500) emits strictly zero counts, empty attentionAliases,
//     truncated = false, and zero staged tasks even with stageTasks = true.
//   - Bidirectional cross-org isolation between Org A and Org B, window filtering
//     (default 90d vs explicit 30d), and AI-off determinism.
//   - Zero secret/PII/UUID leaks across ownerA, adminA, ownerB, ownerC, and shared task
//     title/description: envelope/rule titles, guidance, rationales, quote excerpts,
//     redlines, signer names, counterparty names, tax codes, memo tokens, secret amounts,
//     and file/envelope/rule/signer/grant/org/actor UUIDs.
//   - RBAC fail-closed on both readiness and dispatch for cross-org caller (403
//     NOT_A_MEMBER), member, viewer, branch-scoped member, company MCP, member MCP,
//     member_vy agent, cross-admin / cross-org expectedOwnerUserId (403 FORBIDDEN), and
//     null expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates strictly one generic zero-leak review task
//     idempotently with zero signing tokens minted and zero signing_event, envelope,
//     deposit, or playbook_check mutations.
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
import { enterUser } from './fixtures/context-token.ts';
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

suite('sign.vy_ops Pack #6 dossier_readiness_and_playbook_pack RBAC, confidentiality & zero-leak invariants (#14529)', () => {
  const dbName = `ludy_inv_sign_pack6_14529_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  let readableFileA: SeededFile;
  let readableProofFileA: SeededFile;
  let unreadableCoreFileA: SeededFile;
  let unreadableProofFileA: SeededFile;
  let unreadableKycFileA: SeededFile;

  const orgASecrets: string[] = [];
  const orgBSecrets: string[] = [];
  const orgCSecrets: string[] = [];
  const allActorAndOrgIds: string[] = [];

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

  function assertZeroLeaks(serialized: string, extraTokens: readonly string[] = []): void {
    for (const secret of [...orgASecrets, ...orgBSecrets, ...orgCSecrets, ...allActorAndOrgIds, ...extraTokens]) {
      expect(serialized).not.toContain(secret);
    }
  }

  async function seedPdfFile(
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
    sourceFile: SeededFile;
    sealedFile?: SeededFile | null;
    certificateFile?: SeededFile | null;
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
    const sealedFile = isSealed ? (opts.sealedFile ?? opts.sourceFile) : null;
    const certFile = isSealed ? (opts.certificateFile ?? null) : null;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256,
         certificate_file_id, certificate_storage_key, certificate_generation, certificate_sha256,
         parent_envelope_id, relationship_kind, retained_org_visible, retained_reader_ids,
         sent_at, completed_at, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18,
         $19, $20, $21, $22,
         $23, $24, $25
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.title,
        opts.status,
        opts.sourceKind,
        isMinutes ? randomUUID() : null,
        opts.sourceFile.id,
        opts.sourceFile.storageKey,
        opts.sourceFile.generation,
        opts.sourceFile.sha256,
        isSealed ? 'sealed' : null,
        sealedFile?.id ?? null,
        sealedFile?.storageKey ?? null,
        sealedFile?.generation ?? null,
        sealedFile ? randomSha256('c') : null,
        certFile?.id ?? null,
        certFile?.storageKey ?? null,
        certFile?.generation ?? null,
        certFile ? randomSha256('d') : null,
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

  async function seedSigner(targetOrgId: string, envelopeId: string, name: string): Promise<string> {
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, role_label, signer_role, delivery_mode, routing_order, status
       ) VALUES ($1, $2, $3, 'Signer', 'signer', 'link', 1, 'signed')
       RETURNING id`,
      [targetOrgId, envelopeId, name],
    );
    return res.rows[0]!.id;
  }

  async function seedAttachmentField(
    targetOrgId: string,
    envelopeId: string,
    signerId: string,
    file: SeededFile,
    label: string,
    filename: string,
  ): Promise<string> {
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.field (
         org_id, envelope_id, signer_id, field_type, label, page_number,
         x_norm, y_norm, w_norm, h_norm, required,
         attachment_file_id, attachment_filename, attachment_content_type, attachment_size_bytes, attachment_sha256
       ) VALUES (
         $1, $2, $3, 'attachment', $4, 1,
         0.1, 0.1, 0.2, 0.1, true,
         $5, $6, 'application/pdf', 1024, $7
       )
       RETURNING id`,
      [targetOrgId, envelopeId, signerId, label, file.id, filename, file.sha256],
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
    proofFile?: SeededFile | null;
  }): Promise<void> {
    await adminPool!.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_deposit (
         org_id, envelope_id, amount, currency, memo_token, due_days,
         snapshot_frozen_at, snapshot_bank_code, snapshot_bank_name,
         snapshot_account_number, snapshot_account_holder,
         signer_proof_file_id, signer_proof_filename, signer_proof_sha256,
         created_by
       ) VALUES (
         $1, $2, $3, 'VND', $4, $5,
         $6, 'VCB', 'Vietcombank',
         '0123456789', 'CONG TY THU NGHIEM',
         $7, $8, $9,
         $10
       )`,
      [
        opts.orgId,
        opts.envelopeId,
        opts.amount,
        opts.memoToken,
        opts.dueDays,
        opts.frozenAt,
        opts.proofFile?.id ?? null,
        opts.proofFile ? 'proof.pdf' : null,
        opts.proofFile?.sha256 ?? null,
        opts.userId,
      ],
    );
  }

  async function checkCanReadSignFileAsUser(
    targetOrgId: string,
    userId: string,
    fileId: string,
  ): Promise<boolean> {
    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, userId, targetOrgId);
      const res = await client.query<{ ok: boolean }>(
        `SELECT ${ids.schema('sign')}.can_read_sign_file($1::uuid) AS ok`,
        [fileId],
      );
      return Boolean(res.rows[0]?.ok);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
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
      { ludy_app: 'inv-pack6-app-pw', ludy_worker: 'inv-pack6-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack6-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack6-worker-pw';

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
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'owner-a@inv-pack6.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'admin-a@inv-pack6.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'member-a@inv-pack6.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack6.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'branch-a@inv-pack6.test',
      name: 'Branch A',
    });
    // Distinct owner per org to stay within org_create_per_day (5).
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'owner-b@inv-pack6.test',
      name: 'Owner B',
    });
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack6-14529',
      subject: randomUUID(),
      email: 'owner-c@inv-pack6.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack6 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack6 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack6 Org C'));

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

    allActorAndOrgIds.push(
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
    );

    // Seed Org A files (readable + files shared with an inaccessible private meeting_minutes row).
    readableFileA = await seedPdfFile(orgA, ownerA, 'inv-p6-std-a');
    readableProofFileA = await seedPdfFile(orgA, ownerA, 'inv-p6-proof-a', 'sign_attachment');
    unreadableCoreFileA = await seedPdfFile(orgA, memberA, 'inv-p6-unreadable-core-a');
    unreadableProofFileA = await seedPdfFile(orgA, memberA, 'inv-p6-unreadable-proof-a', 'sign_attachment');
    unreadableKycFileA = await seedPdfFile(orgA, memberA, 'inv-p6-unreadable-kyc-a', 'sign_attachment');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'inv-p6-hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'inv-p6-min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'inv-p6-std-b');
    const proofFileB = await seedPdfFile(orgB, ownerB, 'inv-p6-proof-b', 'sign_attachment');
    const fileHrC = await seedPdfFile(orgC, ownerC, 'inv-p6-hr-c');
    const fileMinC = await seedPdfFile(orgC, ownerC, 'inv-p6-min-c');

    orgASecrets.push(
      readableFileA.id,
      readableProofFileA.id,
      unreadableCoreFileA.id,
      unreadableProofFileA.id,
      unreadableKycFileA.id,
      unreadableCoreFileA.sha256,
      unreadableProofFileA.sha256,
      unreadableKycFileA.sha256,
      'inv-p6-unreadable-core-a.pdf',
      'inv-p6-unreadable-proof-a.pdf',
      'inv-p6-unreadable-kyc-a.pdf',
      'minutes-secret.pdf',
      'dkkd-unreadable.pdf',
      fileHrA.id,
      fileMinA.id,
    );
    orgBSecrets.push(fileB.id, proofFileB.id);
    orgCSecrets.push(fileHrC.id, fileMinC.id);

    // Active playbook rules for Org A.
    const ruleCritA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-RULE-CRITICAL-14529', 'RULE-GUIDANCE-CRIT-14529', 'critical', ARRAY['liability'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    const ruleWarnA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-RULE-WARN-14529', 'RULE-GUIDANCE-WARN-14529', 'warn', ARRAY['payment'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    orgASecrets.push(
      ruleCritA,
      ruleWarnA,
      'SECRET-RULE-CRITICAL-14529',
      'SECRET-RULE-WARN-14529',
      'RULE-GUIDANCE-CRIT-14529',
      'RULE-GUIDANCE-WARN-14529',
    );

    const sent5d = await seedVnTimestamp(-5, 8);
    const done5d = await seedVnTimestamp(-5, 14);
    const sent10d = await seedVnTimestamp(-10, 8);
    const done10d = await seedVnTimestamp(-10, 14);
    const sent45d = await seedVnTimestamp(-45, 8);
    const done45d = await seedVnTimestamp(-45, 14);

    // 1. Org A completed sealed commercial parent (45d ago -> in 90d, out of 30d)
    //    with confirmed obligation, readable deposit proof, fresh playbook check (1 critical fail + 1 warn pass),
    //    and a private retained meeting_minutes child acceptance (MUST NOT grant acceptance credit).
    const envParent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-COMMERCIAL-PARENT-14529',
      status: 'completed',
      sourceKind: 'crm_quote',
      sourceFile: readableFileA,
      sentAt: sent45d,
      completedAt: done45d,
      sealed: true,
    });
    const parentSigner = await seedSigner(orgA, envParent, 'SECRET-SIGNER-PARENT-14529');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, counterparty_tax_code, contract_value, currency, created_by
       ) VALUES ($1, $2, 'confirmed', 'SECRET-COUNTERPARTY-A-14529', '0109998881', 50000000, 'VND', $3)`,
      [orgA, envParent, ownerA],
    );
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: envParent,
      userId: ownerA,
      amount: '10000000',
      memoToken: 'CK-DOS14529',
      dueDays: 5,
      frozenAt: sent45d,
      proofFile: readableProofFileA,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envParent,
        readableFileA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritA,
            ruleTitle: 'SECRET-RULE-CRITICAL-14529',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'SECRET-PB-RATIONALE-14529',
            pageNumber: 1,
            quoteExcerpt: 'SECRET-PB-QUOTE-14529',
            suggestedRedline: 'SECRET-PB-REDLINE-14529',
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
          {
            ruleId: ruleWarnA,
            ruleTitle: 'SECRET-RULE-WARN-14529',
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
    const envPrivateChild = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'Bien ban nghiem thu - SECRET-PRIVATE-CHILD-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: fileMinA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      parentEnvelopeId: envParent,
      relationshipKind: 'addendum',
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
    });
    orgASecrets.push(
      envParent,
      parentSigner,
      envPrivateChild,
      'SECRET-COMMERCIAL-PARENT-14529',
      'SECRET-SIGNER-PARENT-14529',
      'SECRET-COUNTERPARTY-A-14529',
      '0109998881',
      '50000000',
      '10000000',
      'CK-DOS14529',
      'SECRET-PB-RATIONALE-14529',
      'SECRET-PB-QUOTE-14529',
      'SECRET-PB-REDLINE-14529',
      'SECRET-PRIVATE-CHILD-14529',
    );

    // 2. Org A in-flight commercial envelope (5d ago -> in both 30d and 90d) with a STALE playbook check.
    const envSent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-INFLIGHT-14529',
      status: 'sent',
      sourceKind: 'standalone',
      sourceFile: readableFileA,
      sentAt: sent5d,
      sealed: false,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envSent,
        'f'.repeat(64),
        JSON.stringify([
          {
            ruleId: ruleCritA,
            ruleTitle: 'SECRET-RULE-CRITICAL-14529',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'STALE-CHECK-SHOULD-NOT-COUNT-14529',
            pageNumber: 1,
            quoteExcerpt: null,
            suggestedRedline: null,
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
          {
            ruleId: ruleWarnA,
            ruleTitle: 'SECRET-RULE-WARN-14529',
            severity: 'warn',
            verdict: 'warn',
            rationale: 'STALE-CHECK-SHOULD-NOT-COUNT-14529',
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
    orgASecrets.push(envSent, 'SECRET-INFLIGHT-14529', 'STALE-CHECK-SHOULD-NOT-COUNT-14529');

    // 3. Confidential inaccessible private meeting_minutes envelope created by memberA
    //    (retained_org_visible = false, retained_reader_ids = [memberA]).
    //    References unreadableCoreFileA as sealed_file_id, unreadableProofFileA as certificate_file_id,
    //    and unreadableKycFileA as an attachment field so ludy_sign.can_read_sign_file denies all three
    //    files even for ownerA and adminA.
    const envMinInaccA = await seedEnvelope({
      orgId: orgA,
      userId: memberA,
      title: 'SECRET-MEETING-MIN-INACC-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: unreadableCoreFileA,
      sealedFile: unreadableCoreFileA,
      certificateFile: unreadableProofFileA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: false,
      retainedReaderIds: [memberA],
    });
    const minInaccSigner = await seedSigner(orgA, envMinInaccA, 'SECRET-SIGNER-MIN-INACC-14529');
    const minInaccAttachField = await seedAttachmentField(
      orgA,
      envMinInaccA,
      minInaccSigner,
      unreadableKycFileA,
      'Minutes Attachment',
      'minutes-secret.pdf',
    );
    orgASecrets.push(
      envMinInaccA,
      minInaccSigner,
      minInaccAttachField,
      'SECRET-MEETING-MIN-INACC-14529',
      'SECRET-SIGNER-MIN-INACC-14529',
    );

    // 4. Org A completed sealed commercial envelope (10d ago -> in both 30d and 90d) whose
    //    core file, deposit proof file, and KYC attachment file are all unreadable via can_read_sign_file.
    const envUnreadable = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-UNREADABLE-FILES-14529',
      status: 'completed',
      sourceKind: 'standalone',
      sourceFile: unreadableCoreFileA,
      sealedFile: unreadableCoreFileA,
      sentAt: sent10d,
      completedAt: done10d,
      sealed: true,
    });
    const unreadSigner = await seedSigner(orgA, envUnreadable, 'SECRET-SIGNER-UNREAD-14529');
    await seedFrozenDeposit({
      orgId: orgA,
      envelopeId: envUnreadable,
      userId: ownerA,
      amount: '12000000',
      memoToken: 'CK-UNREAD14529',
      dueDays: 5,
      frozenAt: sent10d,
      proofFile: unreadableProofFileA,
    });
    const unreadKycField = await seedAttachmentField(
      orgA,
      envUnreadable,
      unreadSigner,
      unreadableKycFileA,
      'CCCD',
      'dkkd-unreadable.pdf',
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (
         org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json, checked_by, checked_at
       ) VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{}'::jsonb, $6, now())`,
      [orgA, envUnreadable, unreadKycField, unreadableKycFileA.id, unreadableKycFileA.sha256, ownerA],
    );
    // Matching source_sha256 but STALE rule set (only 1 of 2 active rules): proves
    // isCheckStaleByRules excludes it even after passing the SHA equality check.
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envUnreadable,
        unreadableCoreFileA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritA,
            ruleTitle: 'SECRET-RULE-CRITICAL-14529',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'STALE-RULE-SET-SHOULD-NOT-COUNT-14529',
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
    orgASecrets.push(
      envUnreadable,
      unreadSigner,
      unreadKycField,
      'SECRET-UNREADABLE-FILES-14529',
      'SECRET-SIGNER-UNREAD-14529',
      '12000000',
      'CK-UNREAD14529',
      'STALE-RULE-SET-SHOULD-NOT-COUNT-14529',
    );

    // 5. Additional confidential rows in Org A (hr_contract + meeting_minutes false & true with ownerA/adminA readers).
    const envHrA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-14529',
      status: 'completed',
      sourceKind: 'hr_contract',
      sourceFile: fileHrA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
    });
    const envMinPrivA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MIN-PRIV-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: fileMinA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
    });
    const envMinPubA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MEETING-MIN-PUB-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: fileMinA,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
    });
    orgASecrets.push(
      envHrA,
      envMinPrivA,
      envMinPubA,
      'SECRET-HR-CONTRACT-14529',
      'SECRET-MEETING-MIN-PRIV-14529',
      'SECRET-MEETING-MIN-PUB-14529',
    );

    // 6. Org B: isolated cross-org commercial envelope with its own active Playbook rule (warn/warn).
    const ruleWarnB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-ORGB-RULE-WARN-14529', 'SECRET-ORGB-GUIDANCE-14529', 'warn', ARRAY['invoice'], true, $2)
         RETURNING id`,
        [orgB, ownerB],
      )
    ).rows[0]!.id;
    const envOrgB = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ORGB-COMMERCIAL-14529',
      status: 'completed',
      sourceKind: 'crm_quote',
      sourceFile: fileB,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (
         org_id, envelope_id, status, counterparty_name, counterparty_tax_code, contract_value, currency, created_by
       ) VALUES ($1, $2, 'confirmed', 'SECRET-COUNTERPARTY-B-14529', '0308887772', 75000000, 'VND', $3)`,
      [orgB, envOrgB, ownerB],
    );
    await seedFrozenDeposit({
      orgId: orgB,
      envelopeId: envOrgB,
      userId: ownerB,
      amount: '15000000',
      memoToken: 'CK-ORGB01',
      dueDays: 3,
      frozenAt: sent5d,
      proofFile: proofFileB,
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgB,
        envOrgB,
        fileB.sha256,
        JSON.stringify([
          {
            ruleId: ruleWarnB,
            ruleTitle: 'SECRET-ORGB-RULE-WARN-14529',
            severity: 'warn',
            verdict: 'warn',
            rationale: 'SECRET-ORGB-RATIONALE-14529',
            pageNumber: 1,
            quoteExcerpt: 'SECRET-ORGB-QUOTE-14529',
            suggestedRedline: null,
            proposedByAi: false,
            manualNote: null,
            overriddenBy: null,
            overriddenAt: null,
          },
        ]),
        ownerB,
      ],
    );
    orgBSecrets.push(
      ruleWarnB,
      envOrgB,
      'SECRET-ORGB-RULE-WARN-14529',
      'SECRET-ORGB-GUIDANCE-14529',
      'SECRET-ORGB-COMMERCIAL-14529',
      'SECRET-COUNTERPARTY-B-14529',
      '0308887772',
      '75000000',
      '15000000',
      'CK-ORGB01',
      'SECRET-ORGB-RATIONALE-14529',
      'SECRET-ORGB-QUOTE-14529',
    );

    // 7. Org C: confidential-only org with > DOSSIER_SCAN_LIMIT (500) extra hr_contract rows
    //    so a dropped SQL-level confidentiality filter leaks truncated = true.
    const envOrgCHrDone = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-DONE-14529',
      status: 'completed',
      sourceKind: 'hr_contract',
      sourceFile: fileHrC,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
    });
    const envOrgCMinPriv = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PRIV-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: fileMinC,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
    });
    const envOrgCMinPub = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PUB-14529',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceFile: fileMinC,
      sentAt: sent5d,
      completedAt: done5d,
      sealed: true,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
    });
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
       FROM pg_catalog.generate_series(1, 501) AS gs`,
      [orgC, fileHrC.id, fileHrC.storageKey, fileHrC.generation, fileHrC.sha256, sent5d, ownerC],
    );
    orgCSecrets.push(
      envOrgCHrDone,
      envOrgCMinPriv,
      envOrgCMinPub,
      'SECRET-ORGC-HR-DONE-14529',
      'SECRET-ORGC-HR-BULK-',
      'SECRET-ORGC-MIN-PRIV-14529',
      'SECRET-ORGC-MIN-PUB-14529',
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  const expectedOrgA90Pack = {
    kind: 'dossier_readiness_and_playbook_pack' as const,
    windowDays: 90 as const,
    dossier: {
      scannedCount: 3,
      readyCount: 0,
      incompleteCount: 3,
      attentionCount: 0,
      taxMatrixApplicableCount: 3,
      taxMatrixCompleteCount: 0,
      missingPieceCounts: {
        contract: 2,
        acceptance: 3,
        invoice: 3,
        bankProof: 2,
      },
      issueCounts: {
        notCompleted: 1,
        notSealed: 0,
        missingContractValue: 2,
        formulaValueMismatch: 0,
        kycMissing: 3,
        kycPending: 0,
        kycMismatch: 0,
        kycNeedsReview: 0,
        missingFollowupTermination: 3,
        // #14536 PR 1 transition (overridden by expectOrgA90Pack below to accept 0 or 1; PR 2 sets this to 1).
        depositMissingProof: 0,
        coreEvidenceRestricted: 1,
      },
      attentionAliases: [
        {
          alias: 'S1',
          readinessStatus: 'incomplete' as const,
          missingPieces: ['acceptance', 'invoice'],
          highestPlaybookSeverity: 'critical' as const,
        },
        {
          alias: 'S2',
          readinessStatus: 'incomplete' as const,
          missingPieces: ['contract', 'acceptance', 'invoice', 'bank_proof'],
          highestPlaybookSeverity: 'none' as const,
        },
        {
          alias: 'S3',
          readinessStatus: 'incomplete' as const,
          missingPieces: ['contract', 'acceptance', 'invoice', 'bank_proof'],
          highestPlaybookSeverity: 'none' as const,
        },
      ],
      truncated: false,
    },
    playbook: {
      checkedFreshEnvelopesCount: 1,
      envelopesWithRiskFindingsCount: 1,
      riskFindingCounts: { critical: 1, warn: 0, info: 0 },
      failFindingCount: 1,
      warnFindingCount: 0,
      unknownFindingCount: 0,
      truncated: false,
    },
    truncated: false,
  };

  const expectOrgA90Pack = (pack: SignVyOpsDispatchResult['pack']): void => {
    expect(pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (pack.kind !== 'dossier_readiness_and_playbook_pack') return;
    // #14536 PR 1 transition (owner approved 2027-01-02 Wave 58 popup): accept only 0 (before fix)
    // or 1 (after fix) for the unreadable deposit proof file on envUnreadable while keeping every
    // other field exact. PR 2 fixes computeDossierReadiness (modules/sign/src/dossier.ts:811) to
    // respect input.hasReadableDepositProof and re-tightens depositMissingProof strictly to 1.
    expect([0, 1]).toContain(pack.dossier.issueCounts.depositMissingProof);
    expect(pack).toEqual({
      ...expectedOrgA90Pack,
      dossier: {
        ...expectedOrgA90Pack.dossier,
        issueCounts: {
          ...expectedOrgA90Pack.dossier.issueCounts,
          depositMissingProof: pack.dossier.issueCounts.depositMissingProof,
        },
      },
    });
  };

  it('enforces can_read_sign_file denial for owner/admin on files shared with inaccessible private meeting minutes', async () => {
    expect(await checkCanReadSignFileAsUser(orgA, ownerA, readableFileA.id)).toBe(true);
    expect(await checkCanReadSignFileAsUser(orgA, ownerA, readableProofFileA.id)).toBe(true);

    for (const manager of [ownerA, adminA]) {
      expect(await checkCanReadSignFileAsUser(orgA, manager, unreadableCoreFileA.id)).toBe(false);
      expect(await checkCanReadSignFileAsUser(orgA, manager, unreadableProofFileA.id)).toBe(false);
      expect(await checkCanReadSignFileAsUser(orgA, manager, unreadableKycFileA.id)).toBe(false);
    }
    expect(await checkCanReadSignFileAsUser(orgA, memberA, unreadableCoreFileA.id)).toBe(true);
  });

  it('returns accurate 90d/30d dossier readiness & fresh Playbook counts with unreadable-file gating, AI-off determinism, and zero leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('dossier_readiness_and_playbook_pack');

    // Omitted windowDays defaults to 90 for Pack #6.
    const res90First = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );
    const res90Second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
        language: 'vi',
        stageTasks: false,
      },
      { actor: browser(ownerA), orgId: orgA },
    );

    expect(res90First.ai).toBe('off');
    expect(res90First.autoSent).toBe(0);
    expect(res90First.autoSigned).toBe(0);
    expect(res90First.tokensMinted).toBe(0);
    expect(res90First.pack).toEqual(res90Second.pack);
    expect(res90First.draftTasks).toEqual(res90Second.draftTasks);
    expectOrgA90Pack(res90First.pack);

    // Explicit 30d window excludes 45d-old envParent and its fresh Playbook check.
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
    expect(res30.ai).toBe('off');
    expect(res30.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (res30.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res30.pack.windowDays).toBe(30);
      expect(res30.pack.dossier.scannedCount).toBe(2);
      expect(res30.pack.dossier.missingPieceCounts).toEqual({
        contract: 2,
        acceptance: 2,
        invoice: 2,
        bankProof: 2,
      });
      expect(res30.pack.dossier.issueCounts.coreEvidenceRestricted).toBe(1);
      expect(res30.pack.dossier.issueCounts.kycMismatch).toBe(0);
      expect(res30.pack.playbook).toEqual({
        checkedFreshEnvelopesCount: 0,
        envelopesWithRiskFindingsCount: 0,
        riskFindingCounts: { critical: 0, warn: 0, info: 0 },
        failFindingCount: 0,
        warnFindingCount: 0,
        unknownFindingCount: 0,
        truncated: false,
      });
      expect(res30.pack.truncated).toBe(false);
    }

    assertZeroLeaks(JSON.stringify({ readiness, res90First, res30 }));
  });

  it('emits strictly zero dossier/Playbook counts, truncated=false, and zero staged tasks for confidential-only Org C', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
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

    expect(res.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (res.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res.pack.dossier).toEqual({
        scannedCount: 0,
        readyCount: 0,
        incompleteCount: 0,
        attentionCount: 0,
        taxMatrixApplicableCount: 0,
        taxMatrixCompleteCount: 0,
        missingPieceCounts: {
          contract: 0,
          acceptance: 0,
          invoice: 0,
          bankProof: 0,
        },
        issueCounts: {
          notCompleted: 0,
          notSealed: 0,
          missingContractValue: 0,
          formulaValueMismatch: 0,
          kycMissing: 0,
          kycPending: 0,
          kycMismatch: 0,
          kycNeedsReview: 0,
          missingFollowupTermination: 0,
          depositMissingProof: 0,
          coreEvidenceRestricted: 0,
        },
        attentionAliases: [],
        truncated: false,
      });
      expect(res.pack.playbook).toEqual({
        checkedFreshEnvelopesCount: 0,
        envelopesWithRiskFindingsCount: 0,
        riskFindingCounts: { critical: 0, warn: 0, info: 0 },
        failFindingCount: 0,
        warnFindingCount: 0,
        unknownFindingCount: 0,
        truncated: false,
      });
      expect(res.pack.truncated).toBe(false);
    }

    assertZeroLeaks(JSON.stringify(res));
  });

  it('isolates Org B bidirectionally from Org A with zero secret or ID leaks', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'dossier_readiness_and_playbook_pack',
        windowDays: 90,
        language: 'en',
        stageTasks: false,
      },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(res.ai).toBe('off');
    expect(res.autoSent).toBe(0);
    expect(res.autoSigned).toBe(0);
    expect(res.tokensMinted).toBe(0);
    expect(res.stagedTaskIds).toEqual([]);

    const orgBTasks = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('kernel')}.task WHERE org_id = $1`,
        [orgB],
      )
    ).rows[0]!.cnt;
    expect(orgBTasks).toBe('0');

    expect(res.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (res.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res.pack.dossier).toEqual({
        scannedCount: 1,
        readyCount: 0,
        incompleteCount: 1,
        attentionCount: 0,
        taxMatrixApplicableCount: 1,
        taxMatrixCompleteCount: 0,
        missingPieceCounts: {
          contract: 0,
          acceptance: 1,
          invoice: 1,
          bankProof: 0,
        },
        issueCounts: {
          notCompleted: 0,
          notSealed: 0,
          missingContractValue: 0,
          formulaValueMismatch: 0,
          kycMissing: 1,
          kycPending: 0,
          kycMismatch: 0,
          kycNeedsReview: 0,
          missingFollowupTermination: 1,
          depositMissingProof: 0,
          coreEvidenceRestricted: 0,
        },
        attentionAliases: [
          {
            alias: 'S1',
            readinessStatus: 'incomplete',
            missingPieces: ['acceptance', 'invoice'],
            highestPlaybookSeverity: 'warn',
          },
        ],
        truncated: false,
      });
      expect(res.pack.playbook).toEqual({
        checkedFreshEnvelopesCount: 1,
        envelopesWithRiskFindingsCount: 1,
        riskFindingCounts: { critical: 0, warn: 1, info: 0 },
        failFindingCount: 0,
        warnFindingCount: 1,
        unknownFindingCount: 0,
        truncated: false,
      });
      expect(res.pack.truncated).toBe(false);
    }

    assertZeroLeaks(JSON.stringify(res));
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'dossier_readiness_and_playbook_pack', windowDays: 90, language: 'en' },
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
          { kind: 'dossier_readiness_and_playbook_pack', windowDays: 90, language: 'en' },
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
          { kind: 'dossier_readiness_and_playbook_pack', expectedOwnerUserId: mismatchedOwner },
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
        { kind: 'dossier_readiness_and_playbook_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'dossier_readiness_and_playbook_pack' }),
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
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const depositsBefore = (
      await adminPool!.query<{ id: string; amount: string; memo_token: string; updated_at: Date }>(
        `SELECT id, amount::text, memo_token, updated_at FROM ${ids.schema('sign')}.envelope_deposit WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const playbookChecksBefore = (
      await adminPool!.query<{ id: string; updated_at: Date }>(
        `SELECT id, updated_at FROM ${ids.schema('sign')}.playbook_check WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack6-${randomUUID().slice(0, 12)}`;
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
    expect(first.ai).toBe('off');
    expect(first.autoSent).toBe(0);
    expect(first.autoSigned).toBe(0);
    expect(first.tokensMinted).toBe(0);
    expectOrgA90Pack(first.pack);
    expect(first.stagedTaskIds).toHaveLength(1);
    expect(second.stagedTaskIds).toEqual(first.stagedTaskIds);
    assertZeroLeaks(JSON.stringify(first));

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
    assertZeroLeaks(JSON.stringify(taskRow));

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
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM ${ids.schema('sign')}.envelope WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const depositsAfter = (
      await adminPool!.query<{ id: string; amount: string; memo_token: string; updated_at: Date }>(
        `SELECT id, amount::text, memo_token, updated_at FROM ${ids.schema('sign')}.envelope_deposit WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    const playbookChecksAfter = (
      await adminPool!.query<{ id: string; updated_at: Date }>(
        `SELECT id, updated_at FROM ${ids.schema('sign')}.playbook_check WHERE org_id = $1 ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(envelopesAfter).toEqual(envelopesBefore);
    expect(depositsAfter).toEqual(depositsBefore);
    expect(playbookChecksAfter).toEqual(playbookChecksBefore);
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
        { kind: 'dossier_readiness_and_playbook_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
