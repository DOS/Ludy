// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 48-5 sign.vy_ops.dispatch ca_webhooks_and_turnaround_health_pack (#14301):
// - Reuses ludy_sign.ca_connection_list(), ludy_sign.ca_signing_request, ludy_sign.webhook_list(),
//   ludy_sign.webhook_deliveries_list(), computeSignAnalyticsSummary(excludeConfidential: true), and
//   pulse.ts stuck-viewed helpers without migrations.
// - Explicitly excludes hr_contract, meeting_minutes, retained_org_visible = false, and cross-org rows.
// - Verifies zero leaked payload_json, webhook URLs, secret hints, sealed secrets, cert refs, labels,
//   error codes, envelope UUIDs, titles, or signer names.
// - Verifies #62 live-CA gate flag, RBAC fail-closed (member, viewer, branch, MCP, agent, cross-admin,
//   null-owner), generic zero-leak task staging idempotency, zero signing tokens minted, and MODULE_OFF (404).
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

suite('sign.vy_ops.dispatch ca_webhooks_and_turnaround_health_pack DB integration (#14301)', () => {
  const dbName = `ludy_sign_vy_cwt_14301_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedFile(targetOrgId: string, userId: string, tag: string): Promise<SeededFile> {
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

  beforeAll(async () => {
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'cwt-app-pw', ludy_worker: 'cwt-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'cwt-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'cwt-worker-pw';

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
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'owner-a@cwt-14301.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'admin-a@cwt-14301.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'member-a@cwt-14301.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'viewer-a@cwt-14301.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'branch-a@cwt-14301.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-cwt-14301',
      subject: randomUUID(),
      email: 'owner-b@cwt-14301.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy CAWH Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy CAWH Org B'));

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
    const fileHrA = await seedFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedFile(orgA, ownerA, 'min-a');
    const fileB = await seedFile(orgB, ownerB, 'doc-b');

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const daysAgo = (d: number) => new Date(nowMs - d * 86_400_000);

    // Non-confidential envelopes for 30d/90d turnaround & stuck >48h.
    const envCompleted10d = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-PUBLIC-CONTRACT-TITLE-10D',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: daysAgo(10),
      completedAt: new Date(daysAgo(10).getTime() + 12 * 3_600_000),
    });
    const envSentStuck = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-STUCK-TITLE',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: daysAgo(5),
    });
    const envCompleted45d = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'TOP-SECRET-45D-TITLE',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: daysAgo(45),
      completedAt: new Date(daysAgo(45).getTime() + 24 * 3_600_000),
    });
    // Confidential envelopes that MUST be excluded.
    const envHr = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-HR-SALARY-CONTRACT',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: daysAgo(4),
    });
    const envMin = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'CONFIDENTIAL-BOARD-MINUTES',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
      sentAt: daysAgo(3),
      completedAt: daysAgo(2),
    });
    // Cross-org envelope.
    const envB = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-PRIVATE-CONTRACT',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
      sentAt: daysAgo(2),
      completedAt: daysAgo(1),
    });

    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, envelope_id, name, email, role_label, routing_order, signer_role, status, viewed_at)
       VALUES
         ($1, $2, 'Secret Signer One', 'secret1@example.com', 'Client', 1, 'signer', 'viewed', $3),
         ($1, $4, 'Secret HR Signer', 'hr@example.com', 'Employee', 1, 'signer', 'viewed', $3)`,
      [orgA, envSentStuck, hoursAgo(60), envHr],
    );

    secretTokens.push(
      envCompleted10d,
      envSentStuck,
      envCompleted45d,
      envHr,
      envMin,
      envB,
      'TOP-SECRET-PUBLIC-CONTRACT-TITLE-10D',
      'TOP-SECRET-STUCK-TITLE',
      'CONFIDENTIAL-HR-SALARY-CONTRACT',
      'CONFIDENTIAL-BOARD-MINUTES',
      'ORG-B-PRIVATE-CONTRACT',
      'Secret Signer One',
      'secret1@example.com',
      'Secret HR Signer',
    );

    // Seed CA connections in Org A (1 sandbox works, 1 vnpt_smartca failing wrong_credentials [gated #62], 1 disabled misa_wesign untested).
    const caSandboxId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.ca_connection (org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by)
         VALUES ($1, 'sandbox', 'SUPER-SECRET-SANDBOX-LABEL', 'CERT-REF-SECRET-1', 'active', 'k-sbx', 'sealed-secret-envelope-sbx', 'works', now(), $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    const caVnptId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.ca_connection (org_id, provider, label, cert_ref, status, key_id, secret_envelope, last_test_state, last_tested_at, created_by)
         VALUES ($1, 'vnpt_smartca', 'SUPER-SECRET-VNPT-LABEL', 'CERT-REF-SECRET-2', 'active', 'k-vnpt', 'sealed-secret-envelope-vnpt', 'wrong_credentials', now(), $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_sign.ca_connection (org_id, provider, label, cert_ref, status, key_id, secret_envelope, created_by)
       VALUES ($1, 'misa_wesign', 'SUPER-SECRET-MISA-LABEL', 'CERT-REF-SECRET-3', 'disabled', 'k-misa', 'sealed-secret-envelope-misa', $2)`,
      [orgA, ownerA],
    );
    secretTokens.push(
      caSandboxId,
      caVnptId,
      'SUPER-SECRET-SANDBOX-LABEL',
      'SUPER-SECRET-VNPT-LABEL',
      'CERT-REF-SECRET-1',
      'CERT-REF-SECRET-2',
      'sealed-secret-envelope-sbx',
      'sealed-secret-envelope-vnpt',
    );

    const sha = (fill: string) => fill.repeat(64).slice(0, 64);
    await adminPool.query(
      `INSERT INTO ludy_sign.ca_signing_request (
         org_id, envelope_id, ca_connection_id, provider, idempotency_key, digest_sha256, cert_ref, status, error_code, created_at, updated_at, signed_at
       ) VALUES
         ($1, $2, $3, 'sandbox', $4, $5, 'CERT-REF-SECRET-1', 'pending', NULL, $6, now(), NULL),
         ($1, $7, $3, 'sandbox', $8, $9, 'CERT-REF-SECRET-1', 'signed', NULL, $10, $10, $10),
         ($1, $2, $11, 'vnpt_smartca', $12, $13, 'CERT-REF-SECRET-2', 'failed', 'RAW-PROVIDER-ERR-TOKEN-999', $14, $14, NULL),
         ($1, $15, $3, 'sandbox', $16, $17, 'CERT-REF-SECRET-1', 'failed', 'HR-RAW-ERR', $14, $14, NULL),
         ($1, $18, $3, 'sandbox', $19, $20, 'CERT-REF-SECRET-1', 'pending', NULL, $6, $6, NULL),
         ($1, $21, $3, 'sandbox', $22, $23, 'CERT-REF-SECRET-1', 'rejected', NULL, $24, $24, NULL)`,
      [
        orgA,
        envSentStuck,
        caSandboxId,
        randomUUID(),
        sha('1'),
        hoursAgo(60),
        envCompleted10d,
        randomUUID(),
        sha('2'),
        daysAgo(10),
        caVnptId,
        randomUUID(),
        sha('3'),
        daysAgo(5),
        envHr,
        randomUUID(),
        sha('4'),
        envMin,
        randomUUID(),
        sha('5'),
        envCompleted45d,
        randomUUID(),
        sha('6'),
        daysAgo(45),
      ],
    );
    secretTokens.push('RAW-PROVIDER-ERR-TOKEN-999', 'HR-RAW-ERR');

    // Seed webhooks in Org A (1 active failing, 1 disabled paused_reason='failing').
    const whActiveUrl = 'https://hooks.super-secret-example.test/sign-secret-path-1';
    const whPausedUrl = 'https://hooks.super-secret-example.test/sign-secret-path-2';
    const whActiveId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.completed'], true, 'wh-k-1', 'sealed-wh-secret-envelope-1', 'whk_00000001', 3, $3)
         RETURNING id`,
        [orgA, whActiveUrl, ownerA],
      )
    ).rows[0]!.id;
    const whPausedId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.webhook (
           org_id, url, events, enabled, key_id, secret_envelope, secret_hint, consecutive_failures, failing_since, paused_reason, created_by
         ) VALUES ($1, $2, ARRAY['sign.envelope.sent'], false, 'wh-k-2', 'sealed-wh-secret-envelope-2', 'whk_00000002', 10, now(), 'failing', $3)
         RETURNING id`,
        [orgA, whPausedUrl, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(
      whActiveId,
      whPausedId,
      whActiveUrl,
      whPausedUrl,
      'whk_00000001',
      'whk_00000002',
      'sealed-wh-secret-envelope-1',
      'sealed-wh-secret-envelope-2',
    );

    const queuedPingId = randomUUID();
    const queuedPayload = {
      eventId: queuedPingId,
      orgId: orgA,
      eventType: 'ping',
      occurredAt: new Date(nowMs - 60_000).toISOString(),
      status: 'ok',
    };
    secretTokens.push(queuedPingId);

    await adminPool.query(
      `INSERT INTO ludy_sign.webhook_delivery (
         org_id, id, webhook_id, envelope_id, event_type, status, payload_json, attempts, last_code, created_at
       ) VALUES
         ($1, $2, $3, NULL, 'ping', 'queued', $4::jsonb, 0, NULL, $5),
         ($1, $6, $3, $7, 'sign.envelope.completed', 'sent', NULL, 1, 200, $8),
         ($1, $9, $3, $7, 'sign.envelope.completed', 'failed', NULL, 3, 404, $8),
         ($1, $10, $3, $7, 'sign.envelope.completed', 'failed', NULL, 3, 429, $8),
         ($1, $11, $3, $7, 'sign.envelope.completed', 'failed', NULL, 3, 502, $8),
         ($1, $12, $3, $7, 'sign.envelope.completed', 'failed', NULL, 3, NULL, $8),
         ($1, $13, $14, $7, 'sign.envelope.sent', 'dropped', NULL, 0, NULL, $8),
         ($1, $15, $3, $16, 'sign.envelope.completed', 'failed', NULL, 3, 500, $17)`,
      [
        orgA,
        queuedPingId,
        whActiveId,
        JSON.stringify(queuedPayload),
        new Date(nowMs - 60_000),
        randomUUID(),
        envCompleted10d,
        daysAgo(5),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        whPausedId,
        randomUUID(),
        envCompleted45d,
        daysAgo(45),
      ],
    );
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('aggregates CA health, webhook HTTP status failure buckets, and 30d/90d turnaround with zero leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toHaveLength(10);
    expect(readiness.supportedPacks).toContain('ca_webhooks_and_turnaround_health_pack');

    // Omitted windowDays defaults to 30 for Pack #8.
    const res30 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(res30.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
    if (res30.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res30.pack.windowDays).toBe(30);
      expect(res30.pack.ca.liveCaEnabled).toBe(false);
      expect(res30.pack.ca.connections).toMatchObject({
        totalCount: 3,
        activeCount: 2,
        disabledCount: 1,
        sandboxCount: 1,
        liveProviderCount: 2,
        liveCaGatedCount: 2,
        testedWorksCount: 1,
        failingTestCount: 1,
        untestedCount: 1,
      });
      expect(res30.pack.ca.requests).toMatchObject({
        pendingCount: 1,
        stalledOver48hCount: 1,
        signedCount: 1,
        rejectedCount: 0,
        expiredCount: 0,
        failedCount: 1,
        truncated: false,
      });
      expect(res30.pack.webhooks).toMatchObject({
        totalEndpointsCount: 2,
        enabledEndpointsCount: 1,
        disabledEndpointsCount: 1,
        pausedFailingEndpointsCount: 1,
        endpointsWithFailuresCount: 2,
        maxConsecutiveFailures: 10,
        queuedCount: 1,
        sentCount: 1,
        failedCount: 4,
        droppedCount: 1,
        httpStatusBuckets: { s4xx: 1, s429: 1, s5xx: 1, otherOrNetwork: 1 },
        deliveriesTruncated: false,
      });
      expect(res30.pack.turnaround.window30d).toMatchObject({
        windowDays: 30,
        sentCount: 2,
        completedCount: 1,
        completionRatePct: '50.0',
      });
      expect(res30.pack.turnaround.window90d).toMatchObject({
        windowDays: 90,
        sentCount: 3,
        completedCount: 2,
        completionRatePct: '66.7',
      });
      expect(res30.pack.turnaround.stuckViewed48hCount).toBe(1);
    }

    const res90 = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 90, language: 'en', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    if (res90.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
      expect(res90.pack.ca.requests.rejectedCount).toBe(1);
      // Webhook delivery aggregation is capped at 30 days to match webhook_record retention.
      expect(res90.pack.webhooks.failedCount).toBe(4);
      expect(res90.pack.webhooks.httpStatusBuckets.s5xx).toBe(1);
    }

    const serialized = JSON.stringify({ res30, res90 });
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain(ownerA);
    expect(serialized).not.toContain(adminA);
    expect(serialized).not.toContain(orgA);
    expect(serialized).not.toContain(orgB);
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
          { kind: 'ca_webhooks_and_turnaround_health_pack', windowDays: 30, language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'ca_webhooks_and_turnaround_health_pack', expectedOwnerUserId: ownerB },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'ca_webhooks_and_turnaround_health_pack', expectedOwnerUserId: null },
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
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-cwt-${randomUUID().slice(0, 12)}`;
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
        { kind: 'ca_webhooks_and_turnaround_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
