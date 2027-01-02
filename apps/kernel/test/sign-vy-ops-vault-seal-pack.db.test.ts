// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 49-4 sign.vy_ops.dispatch vault_seal_and_scheduled_send_health_pack (#14337):
// - Verifies dedicated aggregate SQL + JS filtering strictly excludes hr_contract, meeting_minutes
//   (both retained_org_visible = false and retained_org_visible = true), and cross-org rows even for owners/admins.
// - Reuses buildVaultPortfolioSummary, classifySealCertExpiry (org_seal_config: mode/enabled/expiryStatus/daysUntilExpiry only),
//   and isScheduleMissed (scheduled_send_at aggregate counts + age buckets only) with zero migrations.
// - Verifies zero leaked cert serials, subjects, issuers, labels, CSC URLs, credential IDs, hints, ciphertexts,
//   envelope IDs, titles, signer emails, user IDs, or org IDs.
// - Verifies RBAC fail-closed (member, viewer, branch, MCP, agent, cross-admin, null-owner),
//   generic zero-leak task staging idempotency, zero signing tokens minted, and MODULE_OFF (404).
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
  vietnamToday,
  type SignVyOpsDispatchResult,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { addDaysIso, signCommands, signQueries } from '@ludy/mod-sign';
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

suite('sign.vy_ops.dispatch vault_seal_and_scheduled_send_health_pack DB integration (#14337)', () => {
  const dbName = `ludy_sign_vy_vs_14337_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    scheduledSendAt?: Date | null;
    scheduledBy?: string | null;
  }): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompleted = opts.status === 'completed';
    const hasSchedule = opts.scheduledSendAt !== undefined && opts.scheduledSendAt !== null;
    const res = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
         source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
         sealed_file_id, sealed_sha256, retained_org_visible, retained_reader_ids,
         sent_at, completed_at, scheduled_send_at, scheduled_by, scheduled_content_hash, created_by
       ) VALUES (
         $1, $2, $3, 'sequential', $4, $5, $6,
         $7, $8, $9, 'passed', $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18, $19, $20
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
        hasSchedule ? opts.scheduledSendAt : null,
        hasSchedule ? (opts.scheduledBy ?? opts.userId) : null,
        hasSchedule ? 'a'.repeat(64) : null,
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
    await setRolePasswords(adminUrl, { ludy_app: 'vs-app-pw', ludy_worker: 'vs-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'vs-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'vs-worker-pw';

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
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'owner-a@vs-14337.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'admin-a@vs-14337.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'member-a@vs-14337.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'viewer-a@vs-14337.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'branch-a@vs-14337.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-vs-14337',
      subject: randomUUID(),
      email: 'owner-b@vs-14337.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy VS Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy VS Org B'));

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

    const fileA = await seedFile(orgA, ownerA, 'doc-a');
    const fileHrA = await seedFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedFile(orgA, ownerA, 'min-a');
    const fileB = await seedFile(orgB, ownerB, 'doc-b');
    const attA = await seedFile(orgA, ownerA, 'kyc-a', 'sign_attachment');
    const attHrA = await seedFile(orgA, ownerA, 'kyc-hr', 'sign_attachment');

    const nowMs = Date.now();
    const todayVn = vietnamToday(new Date(nowMs));
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const daysFromNow = (d: number) => new Date(nowMs + d * 86_400_000);

    // Playbook rule for Org A.
    const ruleCritId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'SECRET-RULE-14337', 'RULE-GUIDANCE-TEXT', 'critical', ARRAY['liability'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(ruleCritId, 'SECRET-RULE-14337', 'RULE-GUIDANCE-TEXT');

    // 1. Non-confidential completed envelope (overdue expiry, VND 10000000, fresh playbook risk fail).
    const envCompletedOverdue = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-VAULT-COMPLETED-OVERDUE',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: hoursAgo(100),
      completedAt: hoursAgo(80),
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'SECRET-VENDOR-OVERDUE', $3::date, 10000000, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envCompletedOverdue, addDaysIso(todayVn, -5), ownerA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envCompletedOverdue,
        fileA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'SECRET-RULE-14337',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'SECRET-PB-RATIONALE-14337',
          },
        ]),
        ownerA,
      ],
    );

    // 2. Non-confidential sent envelope (USD 5000, KYC mismatch).
    const envSent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-VAULT-ACTIVE-SENT',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: hoursAgo(24),
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'SECRET-CUSTOMER-USD', 5000, 'USD', 'confirmed', $3, now(), $3)`,
      [orgA, envSent, ownerA],
    );
    const signerSent = await seedSigner(orgA, envSent, 'Secret Signer A', 'signer-a@vs-14337.test');
    const fieldSent = await seedAttachmentField(orgA, envSent, signerSent, attA, 'CCCD');
    await adminPool.query(
      `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{"manualNote":"SECRET-KYC-NOTE-14337"}'::jsonb)`,
      [orgA, envSent, fieldSent, attA.id, attA.sha256],
    );

    // 3. Non-confidential scheduled drafts:
    //    - 1 stale missed (>24h past, not yet swept)
    //    - 1 swept missed (cleared by worker sign.envelope.scheduled_send_fail with SIGN_SCHEDULE_MISSED)
    //    - 1 swept failed (cleared by worker sign.envelope.scheduled_send_fail with SIGN_SCHEDULE_CONTENT_CHANGED)
    //    - 1 due now (within 24h)
    //    - 1 upcoming (5d)
    const envSchedMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-MISSED',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(40),
      scheduledBy: ownerA,
    });
    const sweptMissedAt = hoursAgo(50);
    const envSchedSweptMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-SWEPT-MISSED',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: sweptMissedAt,
      scheduledBy: ownerA,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envSchedSweptMissed,
        scheduledSendAt: sweptMissedAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_MISSED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgA },
    );
    const sweptChangedAt = hoursAgo(6);
    const envSchedSweptChanged = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-SWEPT-CHANGED',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: sweptChangedAt,
      scheduledBy: ownerA,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envSchedSweptChanged,
        scheduledSendAt: sweptChangedAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgA },
    );
    // Draft that previously failed, was rescheduled, and then cancelled MUST NOT reappear as missed/failed.
    const oldFailAt = hoursAgo(60);
    const envSchedFailReschedCancel = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-RESCHED-CANCEL',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: oldFailAt,
      scheduledBy: ownerA,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envSchedFailReschedCancel,
        scheduledSendAt: oldFailAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_MISSED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgA },
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signing_event (org_id, envelope_id, seq, event_type, actor_type, actor_id, actor_label, document_sha256, payload_json, prev_event_hash, event_hash, occurred_at)
       SELECT $1, $2, se.seq + 1, 'send_schedule_cancelled', 'user', $3, 'Owner A', $4, '{}'::jsonb, se.event_hash, $5, now()
       FROM ludy_sign.signing_event se
       WHERE se.org_id = $1 AND se.envelope_id = $2
       ORDER BY se.seq DESC LIMIT 1`,
      [orgA, envSchedFailReschedCancel, ownerA, fileA.sha256, 'd'.repeat(64)],
    );
    const envSchedDueNow = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-DUE-NOW',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(2),
      scheduledBy: ownerA,
    });
    const envSchedUpcoming = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-SCHEDULED-UPCOMING',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: daysFromNow(5),
      scheduledBy: ownerA,
    });

    // 4. Confidential HR contract (completed w/ overdue obligation + playbook fail + KYC mismatch) MUST BE EXCLUDED for owners/admins!
    const envHrCompleted = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-CONTRACT-COMPLETED-14337',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: hoursAgo(120),
      completedAt: hoursAgo(90),
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'SECRET-EMP-NAME', $3::date, 999999999, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envHrCompleted, addDaysIso(todayVn, -10), ownerA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envHrCompleted,
        fileHrA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'SECRET-RULE-14337',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'SECRET-HR-PB-14337',
          },
        ]),
        ownerA,
      ],
    );
    const signerHr = await seedSigner(orgA, envHrCompleted, 'Secret HR Employee', 'hr-emp@vs-14337.test');
    const fieldHr = await seedAttachmentField(orgA, envHrCompleted, signerHr, attHrA, 'HR CCCD');
    await adminPool.query(
      `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{}'::jsonb)`,
      [orgA, envHrCompleted, fieldHr, attHrA.id, attHrA.sha256],
    );

    // 5. Confidential HR drafts (one stale missed, one worker-swept missed) MUST BE EXCLUDED!
    const envHrSchedMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-SCHEDULED-MISSED',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrA,
      scheduledSendAt: hoursAgo(72),
      scheduledBy: ownerA,
    });
    const hrSweptMissedAt = hoursAgo(80);
    const envHrSchedSweptMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-HR-SCHEDULED-SWEPT-MISSED',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrA,
      scheduledSendAt: hrSweptMissedAt,
      scheduledBy: ownerA,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envHrSchedSweptMissed,
        scheduledSendAt: hrSweptMissedAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_MISSED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgA },
    );

    // 6. Confidential meeting_minutes (retained_org_visible = false AND true) MUST BE EXCLUDED!
    const envMinHidden = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MINUTES-HIDDEN-14337',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
      sentAt: hoursAgo(60),
      completedAt: hoursAgo(50),
    });
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'SECRET-BOARD', $3::date, 777777777, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envMinHidden, addDaysIso(todayVn, 10), ownerA],
    );
    const envMinVisible = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-MINUTES-ORG-VISIBLE-14337',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA],
      sentAt: hoursAgo(55),
      completedAt: hoursAgo(45),
    });

    // 7. Cross-org envelope & seal config in Org B MUST BE EXCLUDED!
    const envB = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'ORG-B-PRIVATE-CONTRACT-14337',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileB,
      scheduledSendAt: hoursAgo(80),
      scheduledBy: ownerB,
    });

    // Seed BYO seal config in Org A with secret metadata that MUST NEVER leak.
    await adminPool.query(
      `INSERT INTO ludy_sign.org_seal_config (
         org_id, mode, enabled, label, csc_base_url, csc_credential_id,
         credential_key_id, credential_ciphertext, credential_hint,
         cert_subject, cert_issuer, cert_serial, cert_valid_from, cert_valid_until, updated_by
       ) VALUES (
         $1, 'csc', true, 'SECRET-SEAL-LABEL-14337', 'https://csc.secret-example.test/api', 'SECRET-CSC-CRED-ID-14337',
         'secret-key-id-14337', $2, 'csc_hint_14337',
         'CN=SECRET-CERT-SUBJECT-14337', 'CN=SECRET-CERT-ISSUER-14337', 'SERIAL-998877665544', $3, $4, $5
       )`,
      [orgA, Buffer.from('SECRET-CIPHERTEXT-BYTES-14337'), hoursAgo(240), daysFromNow(10), ownerA],
    );

    secretTokens.push(
      envCompletedOverdue,
      envSent,
      envSchedMissed,
      envSchedSweptMissed,
      envSchedSweptChanged,
      envSchedFailReschedCancel,
      envSchedDueNow,
      envSchedUpcoming,
      envHrCompleted,
      envHrSchedMissed,
      envHrSchedSweptMissed,
      envMinHidden,
      envMinVisible,
      envB,
      'SECRET-VAULT-COMPLETED-OVERDUE',
      'SECRET-VAULT-ACTIVE-SENT',
      'SECRET-SCHEDULED-MISSED',
      'SECRET-SCHEDULED-SWEPT-MISSED',
      'SECRET-SCHEDULED-SWEPT-CHANGED',
      'SECRET-SCHEDULED-RESCHED-CANCEL',
      'SECRET-SCHEDULED-DUE-NOW',
      'SECRET-SCHEDULED-UPCOMING',
      'SECRET-HR-CONTRACT-COMPLETED-14337',
      'SECRET-HR-SCHEDULED-MISSED',
      'SECRET-HR-SCHEDULED-SWEPT-MISSED',
      'SECRET-MINUTES-HIDDEN-14337',
      'SECRET-MINUTES-ORG-VISIBLE-14337',
      'ORG-B-PRIVATE-CONTRACT-14337',
      'SECRET-VENDOR-OVERDUE',
      'SECRET-CUSTOMER-USD',
      'SECRET-EMP-NAME',
      'SECRET-BOARD',
      'SECRET-PB-RATIONALE-14337',
      'SECRET-HR-PB-14337',
      'SECRET-KYC-NOTE-14337',
      'Secret Signer A',
      'signer-a@vs-14337.test',
      'Secret HR Employee',
      'hr-emp@vs-14337.test',
      'SECRET-SEAL-LABEL-14337',
      'https://csc.secret-example.test/api',
      'SECRET-CSC-CRED-ID-14337',
      'secret-key-id-14337',
      'csc_hint_14337',
      'SECRET-CERT-SUBJECT-14337',
      'SECRET-CERT-ISSUER-14337',
      'SERIAL-998877665544',
      'SECRET-CIPHERTEXT-BYTES-14337',
      '999999999',
      '777777777',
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

  it('excludes hr_contract, meeting_minutes (retained hidden and visible), and cross-org rows for owners/admins with zero seal/PII leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toHaveLength(10);
    expect(readiness.supportedPacks).toContain('vault_seal_and_scheduled_send_health_pack');

    const ownerRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    const adminRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en', stageTasks: false },
      { actor: browser(adminA), orgId: orgA },
    );

    for (const res of [ownerRes, adminRes]) {
      expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
      if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
        // Strictly 8 non-confidential envelopes: 1 completed, 1 sent, 6 drafts (3 queued, 2 swept failed, 1 cancelled after fail).
        expect(res.pack.vault.totalEnvelopes).toBe(8);
        expect(res.pack.vault.statusCounts).toEqual({
          activeCount: 1,
          completedCount: 1,
          draftCount: 6,
          closedCount: 0,
        });
        expect(res.pack.vault.currencyTotals).toEqual([
          {
            currency: 'VND',
            totalValue: '10000000',
            activeValue: '0',
            completedValue: '10000000',
            totalCount: 1,
            activeCount: 0,
            completedCount: 1,
          },
          {
            currency: 'USD',
            totalValue: '5000',
            activeValue: '5000',
            completedValue: '0',
            totalCount: 1,
            activeCount: 1,
            completedCount: 0,
          },
        ]);
        expect(res.pack.vault.expiring.overdueExpired.count).toBe(1);
        expect(res.pack.vault.expiring.within30Days.count).toBe(0);
        expect(res.pack.vault.risks).toEqual({
          playbookOpenRiskEnvelopes: 1,
          playbookFailFindings: 1,
          playbookWarnFindings: 0,
          kycPendingCount: 0,
          kycMismatchCount: 1,
          kycNeedsReviewCount: 0,
        });
        expect(res.pack.seal.mode).toBe('csc');
        expect(res.pack.seal.enabled).toBe(true);
        expect(res.pack.seal.expiryStatus).toBe('expiring_soon');
        expect(res.pack.seal.daysUntilExpiry).toBeGreaterThanOrEqual(9);
        expect(res.pack.seal.daysUntilExpiry).toBeLessThanOrEqual(11);
        expect(res.pack.scheduledSend).toMatchObject({
          totalScheduledCount: 4,
          dueNowCount: 1,
          missedCount: 2,
          failedOtherCount: 1,
          upcomingCount: 1,
          ageBuckets: {
            missed: 2,
            dueNow: 1,
            d0_7: 1,
            d8_14: 0,
            d15_30: 0,
            d31_plus: 0,
          },
          truncated: false,
        });
        expect(res.pack.healthFlags).toEqual([
          'vault_expiring_overdue',
          'vault_playbook_risks',
          'vault_kyc_mismatch',
          'seal_cert_expiring_soon',
          'scheduled_send_missed',
          'scheduled_send_failed',
          'scheduled_send_due_now',
        ]);
      }

      expect(res.ai).toBe('off');
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);

      const serialized = JSON.stringify(res);
      for (const secret of secretTokens) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).not.toContain(ownerA);
      expect(serialized).not.toContain(adminA);
      expect(serialized).not.toContain(orgA);
      expect(serialized).not.toContain(orgB);
    }
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-admin, and null-owner callers', async () => {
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
          { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'vault_seal_and_scheduled_send_health_pack', expectedOwnerUserId: ownerB },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'vault_seal_and_scheduled_send_health_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'vault_seal_and_scheduled_send_health_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-vs-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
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
        { kind: 'vault_seal_and_scheduled_send_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
