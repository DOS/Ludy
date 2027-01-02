// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 57-3 Pack #8
// ca_webhooks_and_turnaround_health_pack (#14301, #14531):
//   - Owner/admin gated non-confidential aggregates across CA connections/requests,
//     webhook endpoint/delivery health (30d retention cap, HTTP status buckets), and
//     30d/90d turnaround plus stuck-viewed (>48h non-cc) counts.
//   - Strictly excludes hr_contract (sent and completed), meeting_minutes
//     (retained_org_visible false or true even when ownerA and adminA are in
//     retained_reader_ids, plus sent meeting_minutes), cc signers viewed >48h,
//     webhook deliveries older than 30d (except queued), and cross-org rows.
//   - Verifies envelope_retained_scope_check DB guardrail rejects non-null
//     retained_org_visible on standalone or sent meeting_minutes envelopes.
//   - Confidential-only Org C (including 2,001 hr_contract sent envelopes, 1,001
//     hr_contract pending CA requests, and an enabled webhook endpoint where
//     webhook_enqueue_internal rejects hr_contract and meeting_minutes) proves
//     SQL-level filtering runs before LIMIT and enqueue confidentiality holds,
//     emitting zero request/delivery/turnaround/stuck counts, null rates/maxPendingHours,
//     empty healthFlags, truncated = false, and zero staged tasks.
//   - Bidirectional cross-org isolation between Org A and Org B with distinct CA
//     providers, test states, webhook failure rates, turnaround stats, and healthFlags.
//   - Verifies AI-off determinism and zero secret/PII/UUID leaks: payload_json,
//     certificateCode, sealedSha256, webhook URLs, secret hints, secret envelopes,
//     key IDs, cert refs, CA labels, raw provider error codes, envelope/file/CA/webhook/
//     delivery/grant/org/actor UUIDs, titles, signer names, and emails.
//   - RBAC fail-closed on both readiness and dispatch for cross-org caller (403 NOT_A_MEMBER),
//     member, viewer, branch-scoped member, company MCP, member MCP, member_vy agent,
//     cross-admin / cross-org expectedOwnerUserId (403 FORBIDDEN), and null
//     expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates strictly one generic zero-leak review task
//     idempotently with zero signing tokens minted and zero mutations to signing_event,
//     ca_connection, ca_signing_request, webhook, or webhook_delivery.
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

suite('sign.vy_ops Pack #8 ca_webhooks_and_turnaround_health_pack RBAC, confidentiality & zero-leak invariants (#14531)', () => {
  const dbName = `ludy_inv_sign_pack8_14531_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let branchEntityA = '';
  let standaloneEnvForGuardrail = '';
  let minSentEnvForGuardrail = '';
  let orgCHrSentId = '';
  let orgCMinPubId = '';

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

  async function seedSharedMeeting(
    targetOrgId: string,
    recorderUserId: string,
    title: string,
  ): Promise<string> {
    const meetingRes = await adminPool!.query<{ id: string }>(
      `INSERT INTO ${ids.schema('meetings')}.meeting (
         org_id, recorder_user_id, visibility, title, status,
         consent_method, consent_confirmed_by, audio_retention_date, text_retention_date
       ) VALUES (
         $1, $2, 'org', $3, 'completed',
         'in_writing', $2,
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30,
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30
       )
       RETURNING id`,
      [targetOrgId, recorderUserId, title],
    );
    const meetingId = meetingRes.rows[0]!.id;
    await adminPool!.query(
      `INSERT INTO ${ids.schema('meetings')}.meeting_result (
         org_id, meeting_id, summary, decisions, feature, stage, tainted
       ) VALUES (
         $1, $2, 'Published minutes summary for invariant test', '[]'::jsonb, 'manual', 'published', false
       )`,
      [targetOrgId, meetingId],
    );
    return meetingId;
  }

  async function seedEnvelope(opts: {
    orgId: string;
    userId: string;
    title: string;
    status: 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    sourceId?: string | null;
    file: SeededFile;
    sentAt: Date;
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
        opts.sourceId ?? (isMinutes ? randomUUID() : null),
        opts.file.id,
        opts.file.storageKey,
        opts.file.generation,
        opts.file.sha256,
        isCompleted ? 'sealed' : null,
        isCompleted ? opts.file.id : null,
        isCompleted ? randomSha256('c') : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? (opts.retainedReaderIds ?? [opts.userId]) : (opts.retainedReaderIds ?? null),
        opts.sentAt,
        isCompleted ? (opts.completedAt ?? new Date(opts.sentAt.getTime() + 12 * 3_600_000)) : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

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
      branchEntityA,
      'owner-a@inv-pack8.test',
      'admin-a@inv-pack8.test',
      'member-a@inv-pack8.test',
      'viewer-a@inv-pack8.test',
      'branch-a@inv-pack8.test',
      'owner-b@inv-pack8.test',
      'owner-c@inv-pack8.test',
    ];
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
      { ludy_app: 'inv-pack8-app-pw', ludy_worker: 'inv-pack8-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack8-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack8-worker-pw';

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
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'owner-a@inv-pack8.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'admin-a@inv-pack8.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'member-a@inv-pack8.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack8.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'branch-a@inv-pack8.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'owner-b@inv-pack8.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack8-14531',
      subject: randomUUID(),
      email: 'owner-c@inv-pack8.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack8 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack8 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack8 Org C'));

    branchEntityA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('kernel')}.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'HN Branch', 'branch', $2) RETURNING id`,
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

    const fileA = await seedPdfFile(orgA, ownerA, 'inv-p8-std-a');
    const fileHrA = await seedPdfFile(orgA, ownerA, 'inv-p8-hr-a');
    const fileMinA = await seedPdfFile(orgA, ownerA, 'inv-p8-min-a');
    const fileB = await seedPdfFile(orgB, ownerB, 'inv-p8-std-b');
    const fileHrC = await seedPdfFile(orgC, ownerC, 'inv-p8-hr-c');
    const fileMinC = await seedPdfFile(orgC, ownerC, 'inv-p8-min-c');
    secretTokens.push(fileA.id, fileHrA.id, fileMinA.id, fileB.id, fileHrC.id, fileMinC.id);

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - Math.round(h * 3_600_000));
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000);

    // Org A non-confidential envelopes for 30d/90d turnaround and stuck >48h checks.
    const envCompleted10d = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-PUBLIC-CONTRACT-10D-14531',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: daysAgo(10),
      completedAt: new Date(daysAgo(10).getTime() + 12 * 3_600_000),
    });
    // Use completed standalone envelope so source_kind check is tested independently of status check.
    standaloneEnvForGuardrail = envCompleted10d;
    const envSentStuck = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-STUCK-TITLE-14531',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: daysAgo(5),
    });
    const envSentCcOnly = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-CC-ONLY-TITLE-14531',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: daysAgo(2),
    });
    const envCompleted45d = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-45D-TITLE-14531',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: daysAgo(45),
      completedAt: new Date(daysAgo(45).getTime() + 24 * 3_600_000),
    });

    // Org A confidential envelopes that MUST be excluded from CA requests, turnaround, and stuck counts.
    const envHrSentA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-HR-SENT-14531',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: daysAgo(4),
    });
    const envHrCompletedA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-HR-COMPLETED-14531',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: daysAgo(3),
      completedAt: new Date(daysAgo(3).getTime() + 2 * 3_600_000),
    });
    const envMinPrivDoneA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-BOARD-MINUTES-PRIV-14531',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
      sentAt: daysAgo(3),
      completedAt: new Date(daysAgo(3).getTime() + 2 * 3_600_000),
    });
    const envMinPubDoneA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-BOARD-MINUTES-PUB-14531',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
      sentAt: daysAgo(3),
      completedAt: new Date(daysAgo(3).getTime() + 2 * 3_600_000),
    });
    // Seed a real org-visible meeting with published minutes so ownerA/adminA pass RLS on envMinSentA.
    const meetingSentA = await seedSharedMeeting(orgA, ownerA, 'CONFIDENTIAL-MEETING-SENT-14531');
    const envMinSentA = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-BOARD-MINUTES-SENT-14531',
      status: 'sent',
      sourceKind: 'meeting_minutes',
      sourceId: meetingSentA,
      file: fileMinA,
      sentAt: daysAgo(3),
    });
    minSentEnvForGuardrail = envMinSentA;
    secretTokens.push(meetingSentA, 'CONFIDENTIAL-MEETING-SENT-14531');

    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, email, role_label, routing_order, signer_role, status, viewed_at
       ) VALUES
         ($1, $2, 'Secret Signer One 14531', 'secret1@inv-pack8.test', 'Client', 1, 'signer', 'viewed', $6),
         ($1, $3, 'Secret CC Viewer 14531', 'cc@inv-pack8.test', 'CC', 1, 'cc', 'viewed', $6),
         ($1, $4, 'Secret HR Signer 14531', 'hr@inv-pack8.test', 'Employee', 1, 'signer', 'viewed', $6),
         ($1, $5, 'Secret Minutes Signer 14531', 'min@inv-pack8.test', 'Director', 1, 'signer', 'viewed', $6)`,
      [orgA, envSentStuck, envSentCcOnly, envHrSentA, envMinSentA, hoursAgo(60.5)],
    );

    secretTokens.push(
      envCompleted10d,
      envSentStuck,
      envSentCcOnly,
      envCompleted45d,
      envHrSentA,
      envHrCompletedA,
      envMinPrivDoneA,
      envMinPubDoneA,
      envMinSentA,
      'TOP-SECRET-PUBLIC-CONTRACT-10D-14531',
      'TOP-SECRET-STUCK-TITLE-14531',
      'TOP-SECRET-CC-ONLY-TITLE-14531',
      'TOP-SECRET-45D-TITLE-14531',
      'CONFIDENTIAL-HR-SENT-14531',
      'CONFIDENTIAL-HR-COMPLETED-14531',
      'CONFIDENTIAL-BOARD-MINUTES-PRIV-14531',
      'CONFIDENTIAL-BOARD-MINUTES-PUB-14531',
      'CONFIDENTIAL-BOARD-MINUTES-SENT-14531',
      'Secret Signer One 14531',
      'secret1@inv-pack8.test',
      'Secret CC Viewer 14531',
      'cc@inv-pack8.test',
      'Secret HR Signer 14531',
      'hr@inv-pack8.test',
      'Secret Minutes Signer 14531',
      'min@inv-pack8.test',
    );

    // Org A CA connections: 1 sandbox active works, 1 vnpt_smartca active failing (gated #62), 1 misa_wesign disabled untested.
    const caSandboxA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.ca_connection (
           org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by
         ) VALUES ($1, 'sandbox', 'SANDBOX-LABEL-14531', 'ca-ref-sbx-1', 'active', 'k-sbx-14531', 'sealed-ca-env-sbx-14531', 'works', now(), $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    const caVnptA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.ca_connection (
           org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by
         ) VALUES ($1, 'vnpt_smartca', 'VNPT-LABEL-14531', 'ca-ref-vnpt-2', 'active', 'k-vnpt-14531', 'sealed-ca-env-vnpt-14531', 'wrong_credentials', now(), $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    const caMisaA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.ca_connection (
           org_id, provider, label, cert_ref, status, key_id, secret_envelope, created_by
         ) VALUES ($1, 'misa_wesign', 'MISA-LABEL-14531', 'ca-ref-misa-3', 'disabled', 'k-misa-14531', 'sealed-ca-env-misa-14531', $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    secretTokens.push(
      caSandboxA,
      caVnptA,
      caMisaA,
      'SANDBOX-LABEL-14531',
      'VNPT-LABEL-14531',
      'MISA-LABEL-14531',
      'ca-ref-sbx-1',
      'ca-ref-vnpt-2',
      'ca-ref-misa-3',
      'k-sbx-14531',
      'k-vnpt-14531',
      'k-misa-14531',
      'sealed-ca-env-sbx-14531',
      'sealed-ca-env-vnpt-14531',
      'sealed-ca-env-misa-14531',
    );

    const caReqRows = await adminPool.query<{ id: string }>(
      `INSERT INTO ${ids.schema('sign')}.ca_signing_request (
         org_id, envelope_id, ca_connection_id, provider, idempotency_key, digest_sha256, cert_ref, status, error_code, created_at, updated_at, signed_at
       ) VALUES
         -- Non-confidential: pending 60.5h (updated_at = now() proves stall age uses created_at).
         ($1, $2, $3, 'sandbox', $11, $21, 'ca-ref-sbx-1', 'pending', NULL, $31, now(), NULL),
         -- Non-confidential: signed 10d ago.
         ($1, $4, $3, 'sandbox', $12, $22, 'ca-ref-sbx-1', 'signed', NULL, $32, $32, $32),
         -- Non-confidential: failed 5d ago with raw provider error token.
         ($1, $2, $5, 'vnpt_smartca', $13, $23, 'ca-ref-vnpt-2', 'failed', 'RAW-PROVIDER-ERR-TOKEN-14531', $33, $33, NULL),
         -- Non-confidential: expired 12d ago.
         ($1, $4, $3, 'sandbox', $14, $24, 'ca-ref-sbx-1', 'expired', NULL, $34, $34, NULL),
         -- Non-confidential: rejected 45d ago (excluded in 30d, included in 90d).
         ($1, $6, $3, 'sandbox', $15, $25, 'ca-ref-sbx-1', 'rejected', NULL, $35, $35, NULL),
         -- Confidential traps (MUST all be excluded).
         ($1, $7, $3, 'sandbox', $16, $26, 'ca-ref-sbx-1', 'failed', 'HR-RAW-ERR-14531', $33, $33, NULL),
         ($1, $7, $3, 'sandbox', $17, $27, 'ca-ref-sbx-1', 'pending', NULL, $36, $36, NULL),
         ($1, $8, $3, 'sandbox', $18, $28, 'ca-ref-sbx-1', 'pending', NULL, $37, $37, NULL),
         ($1, $9, $3, 'sandbox', $19, $29, 'ca-ref-sbx-1', 'pending', NULL, $38, $38, NULL),
         ($1, $10, $3, 'sandbox', $20, $30, 'ca-ref-sbx-1', 'expired', NULL, $33, $33, NULL)
       RETURNING id`,
      [
        orgA,
        envSentStuck,
        caSandboxA,
        envCompleted10d,
        caVnptA,
        envCompleted45d,
        envHrSentA,
        envMinPrivDoneA,
        envMinPubDoneA,
        envMinSentA,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomSha256('1'),
        randomSha256('2'),
        randomSha256('3'),
        randomSha256('4'),
        randomSha256('5'),
        randomSha256('6'),
        randomSha256('7'),
        randomSha256('8'),
        randomSha256('9'),
        randomSha256('0'),
        hoursAgo(60.5),
        daysAgo(10),
        daysAgo(5),
        daysAgo(12),
        daysAgo(45),
        hoursAgo(90.5),
        hoursAgo(95.5),
        hoursAgo(100.5),
      ],
    );
    for (const r of caReqRows.rows) secretTokens.push(r.id);
    secretTokens.push('RAW-PROVIDER-ERR-TOKEN-14531', 'HR-RAW-ERR-14531');

    // Org A webhooks: 1 active failing, 1 disabled paused_reason='failing'.
    const whActiveUrlA = 'https://hooks.super-secret-pack8.test/sign-secret-path-a1';
    const whPausedUrlA = 'https://hooks.super-secret-pack8.test/sign-secret-path-a2';
    const whActiveA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.completed'], true, 'wh-k-a1-14531', 'sealed-wh-secret-envelope-a1', 'whk_00001a01', 3, $3)
         RETURNING id`,
        [orgA, whActiveUrlA, ownerA],
      )
    ).rows[0]!.id;
    const whPausedA = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, failing_since, paused_reason, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.sent'], false, 'wh-k-a2-14531', 'sealed-wh-secret-envelope-a2', 'whk_00001a02', 10, now(), 'failing', $3)
         RETURNING id`,
        [orgA, whPausedUrlA, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(
      whActiveA,
      whPausedA,
      whActiveUrlA,
      whPausedUrlA,
      'wh-k-a1-14531',
      'wh-k-a2-14531',
      'whk_00001a01',
      'whk_00001a02',
      'sealed-wh-secret-envelope-a1',
      'sealed-wh-secret-envelope-a2',
    );

    const queuedPingId = randomUUID();
    const queuedPingPayload = {
      eventId: queuedPingId,
      orgId: orgA,
      eventType: 'ping',
      occurredAt: new Date(nowMs - 60_000).toISOString(),
      status: 'ok',
    };
    const queuedCompletedId = randomUUID();
    const queuedSealedSha = randomSha256('e');
    const queuedCertCode = 'SECRET-CERT-CODE-14531';
    const queuedCompletedPayload = {
      eventId: queuedCompletedId,
      orgId: orgA,
      eventType: 'sign.envelope.completed',
      envelopeId: envCompleted45d,
      occurredAt: daysAgo(45).toISOString(),
      status: 'completed',
      certificateCode: queuedCertCode,
      sealedSha256: queuedSealedSha,
    };
    const settledDeliveryIds = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    secretTokens.push(
      queuedPingId,
      queuedCompletedId,
      queuedCertCode,
      queuedSealedSha,
      ...settledDeliveryIds,
    );

    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.webhook_delivery (
         org_id, id, webhook_id, envelope_id, event_type, status, payload_json, attempts, last_code, created_at
       ) VALUES
         ($1, $2, $3, NULL, 'ping', 'queued', $4::jsonb, 0, NULL, $5),
         -- Queued delivery older than 30d still counts; payload_json must never leak.
         ($1, $6, $3, $7, 'sign.envelope.completed', 'queued', $8::jsonb, 0, NULL, $17),
         ($1, $9, $3, $10, 'sign.envelope.completed', 'sent', NULL, 1, 200, $16),
         ($1, $11, $3, $10, 'sign.envelope.completed', 'failed', NULL, 3, 404, $16),
         ($1, $12, $3, $10, 'sign.envelope.completed', 'failed', NULL, 3, 429, $16),
         ($1, $13, $3, $10, 'sign.envelope.completed', 'failed', NULL, 3, 502, $16),
         ($1, $14, $3, $10, 'sign.envelope.completed', 'failed', NULL, 3, NULL, $16),
         ($1, $15, $18, $10, 'sign.envelope.sent', 'dropped', NULL, 0, NULL, $16),
         -- Settled delivery 45d ago excluded even at windowDays = 90 (30d retention cap).
         ($1, $19, $3, $7, 'sign.envelope.completed', 'failed', NULL, 3, 500, $17)`,
      [
        orgA,
        queuedPingId,
        whActiveA,
        JSON.stringify(queuedPingPayload),
        new Date(nowMs - 60_000),
        queuedCompletedId,
        envCompleted45d,
        JSON.stringify(queuedCompletedPayload),
        settledDeliveryIds[0]!,
        envCompleted10d,
        settledDeliveryIds[1]!,
        settledDeliveryIds[2]!,
        settledDeliveryIds[3]!,
        settledDeliveryIds[4]!,
        settledDeliveryIds[5]!,
        daysAgo(5),
        daysAgo(45),
        whPausedA,
        settledDeliveryIds[6]!,
      ],
    );

    // Org B: distinct CA provider/test state, healthy webhook, and distinct turnaround for cross-org isolation.
    const envBDone = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-PRIVATE-DONE-14531',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
      sentAt: daysAgo(2),
      completedAt: new Date(daysAgo(2).getTime() + 6 * 3_600_000),
    });
    const envBSent = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-PRIVATE-SENT-14531',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileB,
      sentAt: daysAgo(3),
    });
    const caViettelB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.ca_connection (
           org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by
         ) VALUES ($1, 'viettel_mysign', 'ORGB-VIETTEL-LABEL-14531', 'ca-ref-orgb-1', 'active', 'k-orgb-14531', 'sealed-ca-env-orgb-14531', 'unreachable', now(), $2)
         RETURNING id`,
        [orgB, ownerB],
      )
    ).rows[0]!.id;
    const whUrlB = 'https://hooks.super-secret-orgb.test/sign-secret-path-b1';
    const whB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.completed'], true, 'wh-k-b1-14531', 'sealed-wh-secret-envelope-b1', 'whk_00001b01', 0, $3)
         RETURNING id`,
        [orgB, whUrlB, ownerB],
      )
    ).rows[0]!.id;
    const whDelivB = randomUUID();
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.webhook_delivery (
         org_id, id, webhook_id, envelope_id, event_type, status, payload_json, attempts, last_code, created_at
       ) VALUES ($1, $2, $3, $4, 'sign.envelope.completed', 'sent', NULL, 1, 200, $5)`,
      [orgB, whDelivB, whB, envBDone, daysAgo(1)],
    );
    orgBPrivateSecrets.push(
      envBDone,
      envBSent,
      caViettelB,
      whB,
      whDelivB,
      whUrlB,
      'ORG-B-PRIVATE-DONE-14531',
      'ORG-B-PRIVATE-SENT-14531',
      'ORGB-VIETTEL-LABEL-14531',
      'ca-ref-orgb-1',
      'k-orgb-14531',
      'sealed-ca-env-orgb-14531',
      'wh-k-b1-14531',
      'whk_00001b01',
      'sealed-wh-secret-envelope-b1',
    );

    // Org C: confidential-only org with >LIMIT hr_contract envelopes and CA requests to prove
    // SQL-level confidentiality filtering runs before LIMIT (never leaks truncated: true).
    const orgCHrDone = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-DONE-14531',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: daysAgo(2),
      completedAt: new Date(daysAgo(2).getTime() + 4 * 3_600_000),
    });
    const orgCHrSent = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-HR-SENT-14531',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: daysAgo(2),
    });
    orgCHrSentId = orgCHrSent;
    const orgCMinPriv = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PRIV-14531',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
      sentAt: daysAgo(2),
      completedAt: new Date(daysAgo(2).getTime() + 4 * 3_600_000),
    });
    const orgCMinPub = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'SECRET-ORGC-MIN-PUB-14531',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
      sentAt: daysAgo(2),
      completedAt: new Date(daysAgo(2).getTime() + 4 * 3_600_000),
    });
    orgCMinPubId = orgCMinPub;
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, email, role_label, routing_order, signer_role, status, viewed_at
       ) VALUES ($1, $2, 'Secret OrgC HR Signer 14531', 'hr-c@inv-pack8.test', 'Employee', 1, 'signer', 'viewed', $3)`,
      [orgC, orgCHrSent, hoursAgo(60.5)],
    );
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
      [orgC, fileHrC.id, fileHrC.storageKey, fileHrC.generation, fileHrC.sha256, daysAgo(1), ownerC],
    );
    const caSandboxC = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.ca_connection (
           org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by
         ) VALUES ($1, 'sandbox', 'ORGC-SBX-LABEL-14531', 'ca-ref-orgc-1', 'active', 'k-orgc-14531', 'sealed-ca-env-orgc-14531', 'works', now(), $2)
         RETURNING id`,
        [orgC, ownerC],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.ca_signing_request (
         org_id, envelope_id, ca_connection_id, provider, idempotency_key, digest_sha256, cert_ref, status, created_at, updated_at
       )
       SELECT
         $1, $2, $3, 'sandbox', pg_catalog.gen_random_uuid(), pg_catalog.repeat('f', 64), 'ca-ref-orgc-1', 'pending', $4, $4
       FROM pg_catalog.generate_series(1, 1001) AS gs`,
      [orgC, orgCHrSent, caSandboxC, hoursAgo(72.5)],
    );
    // Seed an enabled webhook endpoint in Org C so webhook_enqueue_internal is exercised against confidential envelopes.
    const whUrlC = 'https://hooks.super-secret-orgc.test/sign-secret-path-c1';
    const whC = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.sent', 'sign.envelope.completed'], true, 'wh-k-c1-14531', 'sealed-wh-secret-envelope-c1', 'whk_00001c01', 0, $3)
         RETURNING id`,
        [orgC, whUrlC, ownerC],
      )
    ).rows[0]!.id;
    orgCOnlySecrets.push(
      orgCHrDone,
      orgCHrSent,
      orgCMinPriv,
      orgCMinPub,
      caSandboxC,
      whC,
      whUrlC,
      'wh-k-c1-14531',
      'whk_00001c01',
      'sealed-wh-secret-envelope-c1',
      'SECRET-ORGC-HR-DONE-14531',
      'SECRET-ORGC-HR-SENT-14531',
      'SECRET-ORGC-HR-BULK-',
      'SECRET-ORGC-MIN-PRIV-14531',
      'SECRET-ORGC-MIN-PUB-14531',
      'Secret OrgC HR Signer 14531',
      'hr-c@inv-pack8.test',
      'ORGC-SBX-LABEL-14531',
      'ca-ref-orgc-1',
      'k-orgc-14531',
      'sealed-ca-env-orgc-14531',
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces envelope_retained_scope_check blocking retained_org_visible on standalone or sent meeting_minutes', async () => {
    await expect(
      adminPool!.query(
        `UPDATE ${ids.schema('sign')}.envelope
         SET retained_org_visible = false, retained_reader_ids = ARRAY[$3::uuid]
         WHERE org_id = $1 AND id = $2`,
        [orgA, standaloneEnvForGuardrail, ownerA],
      ),
    ).rejects.toThrow(/envelope_retained_scope_check/i);

    await expect(
      adminPool!.query(
        `UPDATE ${ids.schema('sign')}.envelope
         SET retained_org_visible = false, retained_reader_ids = ARRAY[$3::uuid]
         WHERE org_id = $1 AND id = $2`,
        [orgA, minSentEnvForGuardrail, ownerA],
      ),
    ).rejects.toThrow(/envelope_retained_scope_check/i);
  });

  it('aggregates CA health, webhook HTTP status buckets, and 30d/90d turnaround with AI-off determinism and zero leaks', async () => {
    // Confirm ownerA actually passes RLS for the sent meeting_minutes envelope before asserting Pack #8 excludes it.
    const readableMinSent = await app.query<{ envelope: { id: string } }>(
      'sign.envelope.get',
      { envelopeId: minSentEnvForGuardrail },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readableMinSent.envelope.id).toBe(minSentEnvForGuardrail);

    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('ca_webhooks_and_turnaround_health_pack');

    // Omitted windowDays defaults to 30 for Pack #8; repeated calls are deterministic.
    const res30First = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    const res30Second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res30First.ai).toBe('off');
    expect(res30First.autoSent).toBe(0);
    expect(res30First.autoSigned).toBe(0);
    expect(res30First.tokensMinted).toBe(0);
    expect(res30First.pack).toEqual(res30Second.pack);
    expect(res30First.draftTasks).toEqual(res30Second.draftTasks);
    expect(res30First.draftTasks.map((t) => ({ key: t.key, priority: t.priority, count: t.count }))).toEqual([
      { key: 'sign.ca_health_review', priority: 'high', count: 3 },
      { key: 'sign.webhook_failures_review', priority: 'high', count: 5 },
      { key: 'sign.turnaround_bottleneck_review', priority: 'medium', count: 1 },
    ]);
    expect(res30First.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
    if (res30First.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res30First.pack.windowDays).toBe(30);
      expect(res30First.pack.ca.liveCaEnabled).toBe(false);
      expect(res30First.pack.ca.connections).toEqual({
        totalCount: 3,
        activeCount: 2,
        disabledCount: 1,
        sandboxCount: 1,
        liveProviderCount: 2,
        liveCaGatedCount: 2,
        testedWorksCount: 1,
        failingTestCount: 1,
        untestedCount: 1,
        byProvider: {
          sandbox: 1,
          vnpt_smartca: 1,
          viettel_mysign: 0,
          misa_wesign: 1,
        },
        testStateCounts: {
          works: 1,
          wrong_credentials: 1,
          api_not_enabled: 0,
          ip_not_allowed: 0,
          unreachable: 0,
          signing_needs_person: 0,
          usb_token_unsupported: 0,
        },
      });
      expect(res30First.pack.ca.requests).toMatchObject({
        pendingCount: 1,
        stalledOver48hCount: 1,
        signedCount: 1,
        rejectedCount: 0,
        expiredCount: 1,
        failedCount: 1,
        truncated: false,
      });
      // Stall age is measured from created_at (60.5h), not updated_at (now()) or confidential pending rows (90.5h+).
      expect(res30First.pack.ca.requests.maxPendingHours).toBeGreaterThanOrEqual(59);
      expect(res30First.pack.ca.requests.maxPendingHours).toBeLessThan(70);
      expect(res30First.pack.webhooks).toEqual({
        totalEndpointsCount: 2,
        enabledEndpointsCount: 1,
        disabledEndpointsCount: 1,
        pausedFailingEndpointsCount: 1,
        endpointsWithFailuresCount: 2,
        maxConsecutiveFailures: 10,
        sampledDeliveriesCount: 8,
        queuedCount: 2,
        sentCount: 1,
        failedCount: 4,
        droppedCount: 1,
        failureRatePct: '80.0',
        httpStatusBuckets: { s4xx: 1, s429: 1, s5xx: 1, otherOrNetwork: 1 },
        deliveriesTruncated: false,
      });
      expect(res30First.pack.turnaround).toEqual({
        window30d: {
          windowDays: 30,
          sentCount: 3,
          completedCount: 1,
          inProgressCount: 2,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '33.3',
          medianTurnaroundHours: '12.0',
          avgTurnaroundHours: '12.0',
          truncated: false,
        },
        window90d: {
          windowDays: 90,
          sentCount: 4,
          completedCount: 2,
          inProgressCount: 2,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '50.0',
          medianTurnaroundHours: '18.0',
          avgTurnaroundHours: '18.0',
          truncated: false,
        },
        stuckViewed48hCount: 1,
      });
      expect(res30First.pack.healthFlags).toEqual([
        'ca_live_gated',
        'ca_test_failing',
        'ca_request_stalled_48h',
        'ca_request_failed',
        'webhook_endpoint_paused',
        'webhook_failing_consecutive',
        'webhook_http_429',
        'webhook_http_5xx',
        'webhook_http_4xx',
        'webhook_network_error',
        'turnaround_stuck_viewed_48h',
      ]);
      expect(res30First.pack.truncated).toBe(false);
    }

    const res90 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 90, language: 'en', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res90.ai).toBe('off');
    expect(res90.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
    if (res90.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res90.pack.windowDays).toBe(90);
      expect(res90.pack.ca.requests.rejectedCount).toBe(1);
      // Webhook delivery aggregation is capped at 30 days to match webhook_record retention; queued bypasses the cap.
      expect(res90.pack.webhooks).toMatchObject({
        sampledDeliveriesCount: 8,
        queuedCount: 2,
        sentCount: 1,
        failedCount: 4,
        droppedCount: 1,
        httpStatusBuckets: { s4xx: 1, s429: 1, s5xx: 1, otherOrNetwork: 1 },
      });
    }

    const serialized = JSON.stringify({ readiness, res30First, res90 });
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of allActorAndOrgIds()) {
      expect(serialized).not.toContain(id);
    }
  });

  it('emits zero request/delivery/turnaround counts, null rates, and zero staged tasks for confidential-only Org C even above LIMIT', async () => {
    // Prove webhook_enqueue_internal refuses to enqueue confidential hr_contract and meeting_minutes envelopes.
    // Positive control in a rolled-back transaction: webhook_enqueue_internal MUST enqueue 1 non-confidential row.
    const posClient = await adminPool!.connect();
    try {
      await posClient.query('BEGIN');
      const posSha = randomSha256('b');
      const posFileId = (
        await posClient.query<{ id: string }>(
          `INSERT INTO ${ids.schema('kernel')}.file (
             org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
           ) VALUES ($1, 'pos-ctrl.pdf', 'application/pdf', 1024, $2, $3, $4, 'sign_document', $5)
           RETURNING id`,
          [orgC, `org/${orgC}/${posSha}`, `content:${posSha}`, posSha, ownerC],
        )
      ).rows[0]!.id;
      const posEnvId = (
        await posClient.query<{ id: string }>(
          `INSERT INTO ${ids.schema('sign')}.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, sent_at, created_by
           ) VALUES ($1, 'POS-CTRL-ENVELOPE', 'sent', 'sequential', 'standalone', $2, $3, $4, $5, 'passed', now(), $6)
           RETURNING id`,
          [orgC, posFileId, `org/${orgC}/${posSha}`, `content:${posSha}`, posSha, ownerC],
        )
      ).rows[0]!.id;
      const posEnqueue = (
        await posClient.query<{ enqueued: number }>(
          `SELECT ${ids.schema('sign')}.webhook_enqueue_internal($1::uuid, $2::uuid, 'sign.envelope.sent', 'sent', now()) AS enqueued`,
          [orgC, posEnvId],
        )
      ).rows[0]!.enqueued;
      expect(posEnqueue).toBe(1);
    } finally {
      await posClient.query('ROLLBACK').catch(() => {});
      posClient.release();
    }

    const hrEnqueue = (
      await adminPool!.query<{ enqueued: number }>(
        `SELECT ${ids.schema('sign')}.webhook_enqueue_internal($1::uuid, $2::uuid, 'sign.envelope.sent', 'sent', now()) AS enqueued`,
        [orgC, orgCHrSentId],
      )
    ).rows[0]!.enqueued;
    const minEnqueue = (
      await adminPool!.query<{ enqueued: number }>(
        `SELECT ${ids.schema('sign')}.webhook_enqueue_internal($1::uuid, $2::uuid, 'sign.envelope.completed', 'completed', now()) AS enqueued`,
        [orgC, orgCMinPubId],
      )
    ).rows[0]!.enqueued;
    expect(hrEnqueue).toBe(0);
    expect(minEnqueue).toBe(0);
    const orgCDeliveries = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.webhook_delivery WHERE org_id = $1`,
        [orgC],
      )
    ).rows[0]!.cnt;
    expect(orgCDeliveries).toBe('0');

    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 90, language: 'en', stageTasks: true },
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

    expect(res.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
    if (res.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res.pack.ca.connections.totalCount).toBe(1);
      expect(res.pack.ca.requests).toEqual({
        pendingCount: 0,
        stalledOver48hCount: 0,
        signedCount: 0,
        rejectedCount: 0,
        expiredCount: 0,
        failedCount: 0,
        maxPendingHours: null,
        truncated: false,
      });
      expect(res.pack.webhooks).toEqual({
        totalEndpointsCount: 1,
        enabledEndpointsCount: 1,
        disabledEndpointsCount: 0,
        pausedFailingEndpointsCount: 0,
        endpointsWithFailuresCount: 0,
        maxConsecutiveFailures: 0,
        sampledDeliveriesCount: 0,
        queuedCount: 0,
        sentCount: 0,
        failedCount: 0,
        droppedCount: 0,
        failureRatePct: null,
        httpStatusBuckets: { s4xx: 0, s429: 0, s5xx: 0, otherOrNetwork: 0 },
        deliveriesTruncated: false,
      });
      expect(res.pack.turnaround).toEqual({
        window30d: {
          windowDays: 30,
          sentCount: 0,
          completedCount: 0,
          inProgressCount: 0,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: null,
          medianTurnaroundHours: null,
          avgTurnaroundHours: null,
          truncated: false,
        },
        window90d: {
          windowDays: 90,
          sentCount: 0,
          completedCount: 0,
          inProgressCount: 0,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: null,
          medianTurnaroundHours: null,
          avgTurnaroundHours: null,
          truncated: false,
        },
        stuckViewed48hCount: 0,
      });
      expect(res.pack.healthFlags).toEqual([]);
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of allActorAndOrgIds()) {
      expect(serialized).not.toContain(id);
    }
  });

  it('isolates Org B from Org A across CA connections, webhooks, turnaround, and healthFlags', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, language: 'en', stageTasks: false },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(res.ai).toBe('off');
    expect(res.autoSent).toBe(0);
    expect(res.autoSigned).toBe(0);
    expect(res.tokensMinted).toBe(0);
    expect(res.stagedTaskIds).toEqual([]);
    expect(res.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
    if (res.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res.pack.ca.connections).toEqual({
        totalCount: 1,
        activeCount: 1,
        disabledCount: 0,
        sandboxCount: 0,
        liveProviderCount: 1,
        liveCaGatedCount: 1,
        testedWorksCount: 0,
        failingTestCount: 1,
        untestedCount: 0,
        byProvider: {
          sandbox: 0,
          vnpt_smartca: 0,
          viettel_mysign: 1,
          misa_wesign: 0,
        },
        testStateCounts: {
          works: 0,
          wrong_credentials: 0,
          api_not_enabled: 0,
          ip_not_allowed: 0,
          unreachable: 1,
          signing_needs_person: 0,
          usb_token_unsupported: 0,
        },
      });
      expect(res.pack.ca.requests).toEqual({
        pendingCount: 0,
        stalledOver48hCount: 0,
        signedCount: 0,
        rejectedCount: 0,
        expiredCount: 0,
        failedCount: 0,
        maxPendingHours: null,
        truncated: false,
      });
      expect(res.pack.webhooks).toEqual({
        totalEndpointsCount: 1,
        enabledEndpointsCount: 1,
        disabledEndpointsCount: 0,
        pausedFailingEndpointsCount: 0,
        endpointsWithFailuresCount: 0,
        maxConsecutiveFailures: 0,
        sampledDeliveriesCount: 1,
        queuedCount: 0,
        sentCount: 1,
        failedCount: 0,
        droppedCount: 0,
        failureRatePct: '0.0',
        httpStatusBuckets: { s4xx: 0, s429: 0, s5xx: 0, otherOrNetwork: 0 },
        deliveriesTruncated: false,
      });
      expect(res.pack.turnaround).toEqual({
        window30d: {
          windowDays: 30,
          sentCount: 2,
          completedCount: 1,
          inProgressCount: 1,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '50.0',
          medianTurnaroundHours: '6.0',
          avgTurnaroundHours: '6.0',
          truncated: false,
        },
        window90d: {
          windowDays: 90,
          sentCount: 2,
          completedCount: 1,
          inProgressCount: 1,
          declinedCount: 0,
          expiredCount: 0,
          completionRatePct: '50.0',
          medianTurnaroundHours: '6.0',
          avgTurnaroundHours: '6.0',
          truncated: false,
        },
        stuckViewed48hCount: 0,
      });
      expect(res.pack.healthFlags).toEqual(['ca_live_gated', 'ca_test_failing']);
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of allActorAndOrgIds()) {
      expect(serialized).not.toContain(id);
    }
  });

  it('fails closed for cross-org, non-admin, viewer, branch-scoped, MCP, agent, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, language: 'en' },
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
          { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, language: 'en' },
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
          { kind: 'ca_webhooks_and_turnaround_health_pack', expectedOwnerUserId: mismatchedOwner },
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
        { kind: 'ca_webhooks_and_turnaround_health_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'ca_webhooks_and_turnaround_health_pack' }),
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
    const caConnsBefore = (
      await adminPool!.query<{ id: string; status: string; last_test_state: string | null; updated_at: Date }>(
        `SELECT id, status, last_test_state, updated_at
         FROM ${ids.schema('sign')}.ca_connection
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const caReqsBefore = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at
         FROM ${ids.schema('sign')}.ca_signing_request
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const webhooksBefore = (
      await adminPool!.query<{ id: string; enabled: boolean; consecutive_failures: number; paused_reason: string | null; updated_at: Date }>(
        `SELECT id, enabled, consecutive_failures, paused_reason, updated_at
         FROM ${ids.schema('sign')}.webhook
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const deliveriesBefore = (
      await adminPool!.query<{ id: string; status: string; attempts: number; last_code: number | null }>(
        `SELECT id, status, attempts, last_code
         FROM ${ids.schema('sign')}.webhook_delivery
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack8-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    expect(first.ai).toBe('off');
    expect(first.autoSent).toBe(0);
    expect(first.autoSigned).toBe(0);
    expect(first.tokensMinted).toBe(0);
    expect(first.stagedTaskIds).toHaveLength(1);
    expect(second.stagedTaskIds).toEqual(first.stagedTaskIds);

    const adminSerialized = JSON.stringify(first);
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(adminSerialized).not.toContain(secret);
    }
    for (const id of allActorAndOrgIds()) {
      expect(adminSerialized).not.toContain(id);
    }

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
    for (const secret of [...secretTokens, ...orgBPrivateSecrets, ...orgCOnlySecrets]) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }
    for (const agg of ['80.0', '33.3', '50.0', '404', '429', '502']) {
      expect(taskRow.title).not.toContain(agg);
      expect(taskRow.description).not.toContain(agg);
    }
    for (const id of allActorAndOrgIds()) {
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
    const caConnsAfter = (
      await adminPool!.query<{ id: string; status: string; last_test_state: string | null; updated_at: Date }>(
        `SELECT id, status, last_test_state, updated_at
         FROM ${ids.schema('sign')}.ca_connection
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const caReqsAfter = (
      await adminPool!.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at
         FROM ${ids.schema('sign')}.ca_signing_request
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const webhooksAfter = (
      await adminPool!.query<{ id: string; enabled: boolean; consecutive_failures: number; paused_reason: string | null; updated_at: Date }>(
        `SELECT id, enabled, consecutive_failures, paused_reason, updated_at
         FROM ${ids.schema('sign')}.webhook
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const deliveriesAfter = (
      await adminPool!.query<{ id: string; status: string; attempts: number; last_code: number | null }>(
        `SELECT id, status, attempts, last_code
         FROM ${ids.schema('sign')}.webhook_delivery
         WHERE org_id = $1
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(caConnsAfter).toEqual(caConnsBefore);
    expect(caReqsAfter).toEqual(caReqsBefore);
    expect(webhooksAfter).toEqual(webhooksBefore);
    expect(deliveriesAfter).toEqual(deliveriesBefore);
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
        { kind: 'ca_webhooks_and_turnaround_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
