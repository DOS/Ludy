// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 54-3 Pack #9
// vault_seal_and_scheduled_send_health_pack (#14337, #14485):
//   - Owner/admin gated non-confidential aggregates from vault (envelope status counts,
//     currency totals, expiry buckets, fresh playbook risks, KYC check statuses),
//     org_seal_config (strictly mode, enabled, expiryStatus, daysUntilExpiry), and
//     scheduled_send (queued due/missed/upcoming drafts + 30d unsuppressed worker-swept
//     scheduled_send_failed events).
//   - Strictly excludes hr_contract, meeting_minutes (retained_org_visible false or true,
//     even when the caller is in retained_reader_ids), cancelled-after-fail schedules,
//     and cross-org rows.
//   - Confidential-only org emits zero vault/risk/KYC/scheduled-send counts, null
//     oldestMissedHours, and only seal_byo_disabled_self_signed (no side-channel flag leak).
//   - Bidirectional cross-org isolation for Org A (expiring_soon BYO seal) vs Org B
//     (expired BYO seal, distinct overdue value, distinct oldestMissedHours).
//   - Zero secret/PII/UUID leaks: cert serials, subjects, issuers, labels, CSC URLs,
//     credential IDs, key IDs, hints, ciphertexts, playbook rules/rationales, KYC notes,
//     envelope IDs/titles, signer IDs/names/emails, file/field/rule/grant/org/actor UUIDs.
//   - RBAC fail-closed for member, viewer, branch-scoped member, company MCP, member MCP,
//     member_vy agent, cross-org caller (403 NOT_A_MEMBER), cross-admin
//     expectedOwnerUserId (403 FORBIDDEN), and null expectedOwnerUserId
//     (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates one generic zero-leak review task idempotently
//     with zero signing tokens minted, zero seal config changes, and zero schedule changes.
//   - Disabled sign app fails closed with MODULE_OFF (404) on readiness and dispatch.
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
  vietnamToday,
  type SignVyOpsDispatchResult,
  type SignVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { addDaysIso, signCommands, signQueries } from '@ludy/mod-sign';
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

suite('sign.vy_ops Pack #9 RBAC, confidentiality & zero-leak invariants (#14485)', () => {
  const dbName = `ludy_inv_sign_pack9_14485_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const secretTokens: string[] = [];
  const orgBOnlySecrets: string[] = [];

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
      `INSERT INTO ${ids.schema('sign')}.envelope (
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
        isCompleted ? randomSha256('c') : null,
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
      { ludy_app: 'inv-pack9-app-pw', ludy_worker: 'inv-pack9-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack9-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack9-worker-pw';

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
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'owner-a@inv-pack9.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'admin-a@inv-pack9.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'member-a@inv-pack9.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack9.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'branch-a@inv-pack9.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'owner-b@inv-pack9.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay well within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack9-14485',
      subject: randomUUID(),
      email: 'owner-c@inv-pack9.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack9 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack9 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack9 Org C'));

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
    const fileHrA = await seedFile(orgA, ownerA, 'inv-hr-a');
    const fileMinA = await seedFile(orgA, ownerA, 'inv-min-a');
    const fileB = await seedFile(orgB, ownerB, 'inv-doc-b');
    const fileHrC = await seedFile(orgC, ownerC, 'inv-hr-c');
    const fileMinC = await seedFile(orgC, ownerC, 'inv-min-c');
    const attA = await seedFile(orgA, ownerA, 'inv-kyc-a', 'sign_attachment');
    const attHrA = await seedFile(orgA, ownerA, 'inv-kyc-hr-a', 'sign_attachment');
    const attHrC = await seedFile(orgC, ownerC, 'inv-kyc-hr-c', 'sign_attachment');

    const nowMs = Date.now();
    const todayVn = vietnamToday(new Date(nowMs));
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000);
    const daysFromNow = (d: number) => new Date(nowMs + d * 86_400_000);

    // Playbook rule for Org A.
    const ruleCritId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'INV-RULE-14485', 'INV-RULE-GUIDANCE-14485', 'critical', ARRAY['liability'], true, $2)
         RETURNING id`,
        [orgA, ownerA],
      )
    ).rows[0]!.id;

    // 1. Non-confidential completed envelope (overdue expiry, VND 10000000, fresh playbook risk fail).
    const envCompletedOverdue = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-VAULT-COMPLETED-OVERDUE',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileA,
      sentAt: hoursAgo(100),
      completedAt: hoursAgo(80),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-VENDOR-OVERDUE', $3::date, 10000000, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envCompletedOverdue, addDaysIso(todayVn, -5), ownerA],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envCompletedOverdue,
        fileA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'INV-RULE-14485',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'INV-PB-RATIONALE-14485',
          },
        ]),
        ownerA,
      ],
    );

    // 2. Non-confidential sent envelope (USD 5000, KYC mismatch).
    const envSent = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-VAULT-ACTIVE-SENT',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
      sentAt: hoursAgo(24),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-CUSTOMER-USD', 5000, 'USD', 'confirmed', $3, now(), $3)`,
      [orgA, envSent, ownerA],
    );
    const signerSent = await seedSigner(orgA, envSent, 'Inv Signer A', 'inv-signer-a@pack9.test');
    const fieldSent = await seedAttachmentField(orgA, envSent, signerSent, attA, 'CCCD');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{"manualNote":"INV-KYC-NOTE-14485"}'::jsonb)`,
      [orgA, envSent, fieldSent, attA.id, attA.sha256],
    );

    // 3. Non-confidential scheduled drafts:
    //    - 1 stale missed (40h past, not yet swept)
    //    - 1 swept missed (50h past, cleared by worker with SIGN_SCHEDULE_MISSED)
    //    - 1 swept failed (6h past, cleared by worker with SIGN_SCHEDULE_CONTENT_CHANGED)
    //    - 1 previously failed then cancelled (60h past, must stay excluded from missed/failed)
    //    - 1 due now (2h past)
    //    - 1 upcoming (5d ahead)
    const envSchedMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SCHEDULED-MISSED',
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
      title: 'INV-SCHEDULED-SWEPT-MISSED',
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
      title: 'INV-SCHEDULED-SWEPT-CHANGED',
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
    const oldFailAt = hoursAgo(60);
    const envSchedFailReschedCancel = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SCHEDULED-RESCHED-CANCEL',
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
      `INSERT INTO ${ids.schema('sign')}.signing_event (
         org_id, envelope_id, seq, event_type, actor_type, actor_id, actor_label,
         document_sha256, payload_json, prev_event_hash, event_hash, occurred_at
       )
       SELECT $1, $2, se.seq + 1, 'send_schedule_cancelled', 'user', $3, 'Owner A',
              $4, '{}'::jsonb, se.event_hash, $5, now()
       FROM ${ids.schema('sign')}.signing_event se
       WHERE se.org_id = $1 AND se.envelope_id = $2
       ORDER BY se.seq DESC LIMIT 1`,
      [orgA, envSchedFailReschedCancel, ownerA, fileA.sha256, 'd'.repeat(64)],
    );
    const envSchedDueNow = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SCHEDULED-DUE-NOW',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: hoursAgo(2),
      scheduledBy: ownerA,
    });
    const envSchedUpcoming = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-SCHEDULED-UPCOMING',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileA,
      scheduledSendAt: daysFromNow(5),
      scheduledBy: ownerA,
    });

    // 4. Confidential HR contract in Org A (overdue obligation + playbook fail + KYC mismatch) MUST BE EXCLUDED.
    const envHrCompleted = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-HR-COMPLETED-14485',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrA,
      sentAt: hoursAgo(120),
      completedAt: hoursAgo(90),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-HR-EMP-A', $3::date, 999999999, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envHrCompleted, addDaysIso(todayVn, -10), ownerA],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgA,
        envHrCompleted,
        fileHrA.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritId,
            ruleTitle: 'INV-RULE-14485',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'INV-HR-PB-14485',
          },
        ]),
        ownerA,
      ],
    );
    const signerHr = await seedSigner(orgA, envHrCompleted, 'Inv HR Employee A', 'inv-hr-emp@pack9.test');
    const fieldHr = await seedAttachmentField(orgA, envHrCompleted, signerHr, attHrA, 'HR CCCD');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{}'::jsonb)`,
      [orgA, envHrCompleted, fieldHr, attHrA.id, attHrA.sha256],
    );

    // 5. Confidential HR drafts in Org A (72h missed, 80h swept missed) MUST BE EXCLUDED (and must not bump oldestMissedHours past ~50h).
    const envHrSchedMissed = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-HR-SCHEDULED-MISSED',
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
      title: 'INV-HR-SCHEDULED-SWEPT-MISSED',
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

    // 6. Confidential meeting_minutes in Org A (retained_org_visible = false AND true, caller listed in retained_reader_ids) MUST BE EXCLUDED.
    const envMinHidden = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-MINUTES-HIDDEN-14485',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA, adminA],
      sentAt: hoursAgo(60),
      completedAt: hoursAgo(50),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-BOARD-HIDDEN', $3::date, 777777777, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envMinHidden, addDaysIso(todayVn, 10), ownerA],
    );
    const envMinVisible = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-MINUTES-VISIBLE-14485',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerA, adminA],
      sentAt: hoursAgo(55),
      completedAt: hoursAgo(45),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-BOARD-VISIBLE', $3::date, 555555555, 'VND', 'confirmed', $4, now(), $4)`,
      [orgA, envMinVisible, addDaysIso(todayVn, -3), ownerA],
    );

    // 7. BYO seal config in Org A (expiring_soon) with secret cert/CSC fields that MUST NEVER leak.
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.org_seal_config (
         org_id, mode, enabled, label, csc_base_url, csc_credential_id,
         credential_key_id, credential_ciphertext, credential_hint,
         cert_subject, cert_issuer, cert_serial, cert_valid_from, cert_valid_until, updated_by
       ) VALUES (
         $1, 'csc', true, 'INV-SEAL-LABEL-A-14485', 'https://csc-a.secret-example.test/api', 'INV-CSC-CRED-A-14485',
         'inv-seal-key-a-14485', $2, 'csc_hint_a_14485',
         'CN=INV-CERT-SUBJECT-A-14485', 'CN=INV-CERT-ISSUER-A-14485', 'SERIAL-A-9988776655', $3, $4, $5
       )`,
      [orgA, Buffer.from('INV-CIPHERTEXT-A-14485'), hoursAgo(240), daysFromNow(10), ownerA],
    );

    // 8. Org B cross-org isolation dataset (distinct 80h missed draft, distinct overdue 2500000 VND, EXPIRED BYO seal).
    const envBMissed = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'INV-ORGB-PRIVATE-MISSED-14485',
      status: 'draft',
      sourceKind: 'standalone',
      file: fileB,
      scheduledSendAt: hoursAgo(80),
      scheduledBy: ownerB,
    });
    const envBCompleted = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'INV-ORGB-PRIVATE-COMPLETED-14485',
      status: 'completed',
      sourceKind: 'standalone',
      file: fileB,
      sentAt: hoursAgo(120),
      completedAt: hoursAgo(96),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-ORGB-VENDOR', $3::date, 2500000, 'VND', 'confirmed', $4, now(), $4)`,
      [orgB, envBCompleted, addDaysIso(todayVn, -2), ownerB],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.org_seal_config (
         org_id, mode, enabled, label, csc_base_url, csc_credential_id,
         credential_key_id, credential_ciphertext, credential_hint,
         cert_subject, cert_issuer, cert_serial, cert_valid_from, cert_valid_until, updated_by
       ) VALUES (
         $1, 'csc', true, 'INV-SEAL-LABEL-B-14485', 'https://csc-b.secret-example.test/api', 'INV-CSC-CRED-B-14485',
         'inv-seal-key-b-14485', $2, 'csc_hint_b_14485',
         'CN=INV-CERT-SUBJECT-B-14485', 'CN=INV-CERT-ISSUER-B-14485', 'SERIAL-B-1122334455', $3, $4, $5
       )`,
      [orgB, Buffer.from('INV-CIPHERTEXT-B-14485'), hoursAgo(480), hoursAgo(24), ownerB],
    );

    // 9. Org C confidential-only dataset (active playbook rule + hr_contract + meeting_minutes hidden & visible, NO BYO seal config).
    const ruleCritC = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.playbook_rule (org_id, title, guidance, severity, match_keywords, active, created_by)
         VALUES ($1, 'INV-RULE-ORGC-14485', 'INV-RULE-ORGC-GUIDANCE', 'critical', ARRAY['liability'], true, $2)
         RETURNING id`,
        [orgC, ownerC],
      )
    ).rows[0]!.id;
    const envOrgCHrCompleted = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-HR-COMPLETED-14485',
      status: 'completed',
      sourceKind: 'hr_contract',
      file: fileHrC,
      sentAt: hoursAgo(120),
      completedAt: hoursAgo(90),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-ORGC-EMP', $3::date, 888888888, 'VND', 'confirmed', $4, now(), $4)`,
      [orgC, envOrgCHrCompleted, addDaysIso(todayVn, -7), ownerC],
    );
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.playbook_check (org_id, envelope_id, source_sha256, mode, findings_json, created_by)
       VALUES ($1, $2, $3, 'deterministic', $4::jsonb, $5)`,
      [
        orgC,
        envOrgCHrCompleted,
        fileHrC.sha256,
        JSON.stringify([
          {
            ruleId: ruleCritC,
            ruleTitle: 'INV-RULE-ORGC-14485',
            severity: 'critical',
            verdict: 'fail',
            rationale: 'INV-ORGC-HR-PB-14485',
          },
        ]),
        ownerC,
      ],
    );
    const signerHrC = await seedSigner(orgC, envOrgCHrCompleted, 'Inv OrgC HR', 'inv-orgc-hr@pack9.test');
    const fieldHrC = await seedAttachmentField(orgC, envOrgCHrCompleted, signerHrC, attHrC, 'HR CCCD C');
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode, findings_json)
       VALUES ($1, $2, $3, $4, $5, 'mismatch', 'deterministic', '{}'::jsonb)`,
      [orgC, envOrgCHrCompleted, fieldHrC, attHrC.id, attHrC.sha256],
    );
    const envOrgCHrMissed = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-HR-MISSED-14485',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrC,
      scheduledSendAt: hoursAgo(72),
      scheduledBy: ownerC,
    });
    const envOrgCHrDueNow = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-HR-DUE-NOW-14485',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrC,
      scheduledSendAt: hoursAgo(2),
      scheduledBy: ownerC,
    });
    const orgCSweptMissedAt = hoursAgo(80);
    const envOrgCHrSweptMissed = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-HR-SWEPT-MISSED-14485',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrC,
      scheduledSendAt: orgCSweptMissedAt,
      scheduledBy: ownerC,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envOrgCHrSweptMissed,
        scheduledSendAt: orgCSweptMissedAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_MISSED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgC },
    );
    const orgCSweptChangedAt = hoursAgo(6);
    const envOrgCHrSweptChanged = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-HR-SWEPT-CHANGED-14485',
      status: 'draft',
      sourceKind: 'hr_contract',
      file: fileHrC,
      scheduledSendAt: orgCSweptChangedAt,
      scheduledBy: ownerC,
    });
    await worker.execute(
      'sign.envelope.scheduled_send_fail',
      {
        envelopeId: envOrgCHrSweptChanged,
        scheduledSendAt: orgCSweptChangedAt.toISOString(),
        errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED',
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: orgC },
    );
    const envOrgCMinHidden = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-MIN-HIDDEN-14485',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: false,
      retainedReaderIds: [ownerC],
      sentAt: hoursAgo(60),
      completedAt: hoursAgo(50),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-ORGC-BOARD-HIDDEN', $3::date, 666666666, 'VND', 'confirmed', $4, now(), $4)`,
      [orgC, envOrgCMinHidden, addDaysIso(todayVn, -4), ownerC],
    );
    const envOrgCMinVisible = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ORGC-MIN-VISIBLE-14485',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: true,
      retainedReaderIds: [ownerC],
      sentAt: hoursAgo(55),
      completedAt: hoursAgo(45),
    });
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.envelope_obligation (org_id, envelope_id, counterparty_name, expiry_date, contract_value, currency, status, confirmed_by, confirmed_at, created_by)
       VALUES ($1, $2, 'INV-ORGC-BOARD-VISIBLE', $3::date, 444444444, 'VND', 'confirmed', $4, now(), $4)`,
      [orgC, envOrgCMinVisible, addDaysIso(todayVn, 15), ownerC],
    );

    secretTokens.push(
      fileA.id,
      fileHrA.id,
      fileMinA.id,
      fileB.id,
      fileHrC.id,
      fileMinC.id,
      attA.id,
      attHrA.id,
      attHrC.id,
      ruleCritId,
      ruleCritC,
      signerSent,
      signerHr,
      signerHrC,
      fieldSent,
      fieldHr,
      fieldHrC,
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
      envBMissed,
      envBCompleted,
      envOrgCHrCompleted,
      envOrgCHrMissed,
      envOrgCHrDueNow,
      envOrgCHrSweptMissed,
      envOrgCHrSweptChanged,
      envOrgCMinHidden,
      envOrgCMinVisible,
      companyGrantA,
      memberGrantA,
      'd'.repeat(64),
      'INV-RULE-14485',
      'INV-RULE-GUIDANCE-14485',
      'INV-RULE-ORGC-14485',
      'INV-RULE-ORGC-GUIDANCE',
      'INV-VAULT-COMPLETED-OVERDUE',
      'INV-VAULT-ACTIVE-SENT',
      'INV-SCHEDULED-MISSED',
      'INV-SCHEDULED-SWEPT-MISSED',
      'INV-SCHEDULED-SWEPT-CHANGED',
      'INV-SCHEDULED-RESCHED-CANCEL',
      'INV-SCHEDULED-DUE-NOW',
      'INV-SCHEDULED-UPCOMING',
      'INV-HR-COMPLETED-14485',
      'INV-HR-SCHEDULED-MISSED',
      'INV-HR-SCHEDULED-SWEPT-MISSED',
      'INV-MINUTES-HIDDEN-14485',
      'INV-MINUTES-VISIBLE-14485',
      'INV-ORGB-PRIVATE-MISSED-14485',
      'INV-ORGB-PRIVATE-COMPLETED-14485',
      'INV-ORGC-HR-COMPLETED-14485',
      'INV-ORGC-HR-MISSED-14485',
      'INV-ORGC-HR-DUE-NOW-14485',
      'INV-ORGC-HR-SWEPT-MISSED-14485',
      'INV-ORGC-HR-SWEPT-CHANGED-14485',
      'INV-ORGC-MIN-HIDDEN-14485',
      'INV-ORGC-MIN-VISIBLE-14485',
      'INV-VENDOR-OVERDUE',
      'INV-CUSTOMER-USD',
      'INV-HR-EMP-A',
      'INV-BOARD-HIDDEN',
      'INV-BOARD-VISIBLE',
      'INV-ORGB-VENDOR',
      'INV-ORGC-EMP',
      'INV-ORGC-BOARD-HIDDEN',
      'INV-ORGC-BOARD-VISIBLE',
      'INV-PB-RATIONALE-14485',
      'INV-HR-PB-14485',
      'INV-ORGC-HR-PB-14485',
      'INV-KYC-NOTE-14485',
      'Inv Signer A',
      'inv-signer-a@pack9.test',
      'Inv HR Employee A',
      'inv-hr-emp@pack9.test',
      'Inv OrgC HR',
      'inv-orgc-hr@pack9.test',
      'INV-SEAL-LABEL-A-14485',
      'https://csc-a.secret-example.test/api',
      'INV-CSC-CRED-A-14485',
      'inv-seal-key-a-14485',
      'csc_hint_a_14485',
      'INV-CERT-SUBJECT-A-14485',
      'INV-CERT-ISSUER-A-14485',
      'SERIAL-A-9988776655',
      'INV-CIPHERTEXT-A-14485',
      'INV-SEAL-LABEL-B-14485',
      'https://csc-b.secret-example.test/api',
      'INV-CSC-CRED-B-14485',
      'inv-seal-key-b-14485',
      'csc_hint_b_14485',
      'INV-CERT-SUBJECT-B-14485',
      'INV-CERT-ISSUER-B-14485',
      'SERIAL-B-1122334455',
      'INV-CIPHERTEXT-B-14485',
      '999999999',
      '777777777',
      '555555555',
      '888888888',
      '666666666',
      '444444444',
    );
    orgBOnlySecrets.push('"2500000"', 'seal_cert_expired');
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('excludes hr_contract, meeting_minutes (retained hidden and visible, even in retained_reader_ids), and cross-org rows with zero seal/PII/UUID leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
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

    const allActorAndOrgIds = [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC];
    for (const res of [ownerRes, adminRes]) {
      expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
      if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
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
        expect(res.pack.vault.expiring.overdueExpired).toEqual({
          count: 1,
          valuesByCurrency: [{ currency: 'VND', amount: '10000000', contractCount: 1 }],
        });
        expect(res.pack.vault.expiring.within30Days.count).toBe(0);
        expect(res.pack.vault.risks).toEqual({
          playbookOpenRiskEnvelopes: 1,
          playbookFailFindings: 1,
          playbookWarnFindings: 0,
          kycPendingCount: 0,
          kycMismatchCount: 1,
          kycNeedsReviewCount: 0,
        });
        expect(res.pack.vault.truncated).toBe(false);

        expect(Object.keys(res.pack.seal).sort()).toEqual([
          'daysUntilExpiry',
          'enabled',
          'expiryStatus',
          'mode',
        ]);
        expect(res.pack.seal.mode).toBe('csc');
        expect(res.pack.seal.enabled).toBe(true);
        expect(res.pack.seal.expiryStatus).toBe('expiring_soon');
        expect(res.pack.seal.daysUntilExpiry).toBeGreaterThanOrEqual(9);
        expect(res.pack.seal.daysUntilExpiry).toBeLessThanOrEqual(11);

        expect(Object.keys(res.pack.scheduledSend).sort()).toEqual([
          'ageBuckets',
          'dueNowCount',
          'failedOtherCount',
          'missedCount',
          'oldestMissedHours',
          'totalScheduledCount',
          'truncated',
          'upcomingCount',
        ]);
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
        // Non-confidential oldest missed is ~50h; confidential HR (72h/80h) and Org B (80h) must not bump it.
        expect(res.pack.scheduledSend.oldestMissedHours).toBeGreaterThanOrEqual(48);
        expect(res.pack.scheduledSend.oldestMissedHours).toBeLessThanOrEqual(52);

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
      for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
        expect(serialized).not.toContain(secret);
      }
      for (const id of allActorAndOrgIds) {
        expect(serialized).not.toContain(id);
      }
    }
  });

  it('emits zero counts, null oldestMissedHours, and no side-channel flags for confidential-only org', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en', stageTasks: false },
      { actor: browser(ownerC), orgId: orgC },
    );
    expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
    if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
      expect(res.pack.vault.totalEnvelopes).toBe(0);
      expect(res.pack.vault.statusCounts).toEqual({
        activeCount: 0,
        completedCount: 0,
        draftCount: 0,
        closedCount: 0,
      });
      expect(res.pack.vault.currencyTotals).toEqual([]);
      expect(res.pack.vault.expiring.overdueExpired).toEqual({ count: 0, valuesByCurrency: [] });
      expect(res.pack.vault.expiring.within30Days.count).toBe(0);
      expect(res.pack.vault.expiring.within60Days.count).toBe(0);
      expect(res.pack.vault.expiring.within90Days.count).toBe(0);
      expect(res.pack.vault.risks).toEqual({
        playbookOpenRiskEnvelopes: 0,
        playbookFailFindings: 0,
        playbookWarnFindings: 0,
        kycPendingCount: 0,
        kycMismatchCount: 0,
        kycNeedsReviewCount: 0,
      });
      expect(res.pack.seal).toEqual({
        mode: 'self_signed',
        enabled: false,
        expiryStatus: 'none',
        daysUntilExpiry: null,
      });
      expect(res.pack.scheduledSend).toEqual({
        totalScheduledCount: 0,
        dueNowCount: 0,
        missedCount: 0,
        failedOtherCount: 0,
        upcomingCount: 0,
        oldestMissedHours: null,
        ageBuckets: {
          missed: 0,
          dueNow: 0,
          d0_7: 0,
          d8_14: 0,
          d15_30: 0,
          d31_plus: 0,
        },
        truncated: false,
      });
      expect(res.pack.healthFlags).toEqual(['seal_byo_disabled_self_signed']);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('isolates Org B vault, expired BYO seal status, and scheduled sends from Org A', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en', stageTasks: false },
      { actor: browser(ownerB), orgId: orgB },
    );
    expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
    if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
      expect(res.pack.vault.totalEnvelopes).toBe(2);
      expect(res.pack.vault.statusCounts).toEqual({
        activeCount: 0,
        completedCount: 1,
        draftCount: 1,
        closedCount: 0,
      });
      expect(res.pack.vault.currencyTotals).toEqual([
        {
          currency: 'VND',
          totalValue: '2500000',
          activeValue: '0',
          completedValue: '2500000',
          totalCount: 1,
          activeCount: 0,
          completedCount: 1,
        },
      ]);
      expect(res.pack.vault.expiring.overdueExpired).toEqual({
        count: 1,
        valuesByCurrency: [{ currency: 'VND', amount: '2500000', contractCount: 1 }],
      });
      expect(res.pack.vault.risks).toEqual({
        playbookOpenRiskEnvelopes: 0,
        playbookFailFindings: 0,
        playbookWarnFindings: 0,
        kycPendingCount: 0,
        kycMismatchCount: 0,
        kycNeedsReviewCount: 0,
      });
      expect(res.pack.seal).toEqual({
        mode: 'csc',
        enabled: true,
        expiryStatus: 'expired',
        daysUntilExpiry: 0,
      });
      expect(res.pack.scheduledSend.totalScheduledCount).toBe(1);
      expect(res.pack.scheduledSend.missedCount).toBe(1);
      expect(res.pack.scheduledSend.failedOtherCount).toBe(0);
      expect(res.pack.scheduledSend.dueNowCount).toBe(0);
      expect(res.pack.scheduledSend.oldestMissedHours).toBeGreaterThanOrEqual(78);
      expect(res.pack.scheduledSend.oldestMissedHours).toBeLessThanOrEqual(82);
      expect(res.pack.healthFlags).toEqual([
        'vault_expiring_overdue',
        'seal_cert_expired',
        'scheduled_send_missed',
      ]);
    }

    const serialized = JSON.stringify(res);
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    // Compare quoted JSON values so Org A's "5000" does not collide with Org B's "2500000".
    for (const orgAAgg of ['"10000000"', '"5000"', '"USD"', 'seal_cert_expiring_soon']) {
      expect(serialized).not.toContain(orgAAgg);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en' },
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
          { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        app.query(SIGN_VY_OPS_READINESS_QUERY, {}, { actor, orgId: orgA }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Same-org cross-admin and cross-org expectedOwnerUserId must both fail closed.
    for (const mismatchedOwner of [adminA, ownerB]) {
      await expect(
        app.execute(
          SIGN_VY_OPS_DISPATCH_COMMAND,
          { kind: 'vault_seal_and_scheduled_send_health_pack', expectedOwnerUserId: mismatchedOwner },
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
        { kind: 'vault_seal_and_scheduled_send_health_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'vault_seal_and_scheduled_send_health_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      vyRt.query(SIGN_VY_OPS_READINESS_QUERY, {}),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak task idempotently with zero token mints, seal edits, or schedule changes', async () => {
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
    const scheduledBefore = (
      await adminPool!.query<{
        id: string;
        scheduled_send_at: Date | null;
        scheduled_by: string | null;
        scheduled_content_hash: string | null;
      }>(
        `SELECT id, scheduled_send_at, scheduled_by, scheduled_content_hash
         FROM ${ids.schema('sign')}.envelope
         WHERE org_id = $1 AND scheduled_send_at IS NOT NULL
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const sealBefore = (
      await adminPool!.query<{
        mode: string;
        enabled: boolean;
        label: string | null;
        csc_base_url: string | null;
        csc_credential_id: string | null;
        credential_key_id: string | null;
        credential_ciphertext: Buffer | null;
        credential_hint: string | null;
        cert_subject: string | null;
        cert_issuer: string | null;
        cert_serial: string | null;
        cert_valid_from: Date | null;
        cert_valid_until: Date | null;
        updated_at: Date;
        updated_by: string;
      }>(
        `SELECT mode, enabled, label, csc_base_url, csc_credential_id,
                credential_key_id, credential_ciphertext, credential_hint,
                cert_subject, cert_issuer, cert_serial, cert_valid_from,
                cert_valid_until, updated_at, updated_by
         FROM ${ids.schema('sign')}.org_seal_config
         WHERE org_id = $1`,
        [orgA],
      )
    ).rows;

    const idemKey = `inv-sign-pack9-${randomUUID().slice(0, 12)}`;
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
    for (const secret of [...secretTokens, ...orgBOnlySecrets]) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }
    for (const agg of ['10000000', '5000', '2500000']) {
      expect(taskRow.title).not.toContain(agg);
      expect(taskRow.description).not.toContain(agg);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(taskRow.title).not.toContain(id);
      expect(taskRow.description).not.toContain(id);
    }

    const tokensAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const scheduledAfter = (
      await adminPool!.query<{
        id: string;
        scheduled_send_at: Date | null;
        scheduled_by: string | null;
        scheduled_content_hash: string | null;
      }>(
        `SELECT id, scheduled_send_at, scheduled_by, scheduled_content_hash
         FROM ${ids.schema('sign')}.envelope
         WHERE org_id = $1 AND scheduled_send_at IS NOT NULL
         ORDER BY id`,
        [orgA],
      )
    ).rows;
    const sealAfter = (
      await adminPool!.query<{
        mode: string;
        enabled: boolean;
        label: string | null;
        csc_base_url: string | null;
        csc_credential_id: string | null;
        credential_key_id: string | null;
        credential_ciphertext: Buffer | null;
        credential_hint: string | null;
        cert_subject: string | null;
        cert_issuer: string | null;
        cert_serial: string | null;
        cert_valid_from: Date | null;
        cert_valid_until: Date | null;
        updated_at: Date;
        updated_by: string;
      }>(
        `SELECT mode, enabled, label, csc_base_url, csc_credential_id,
                credential_key_id, credential_ciphertext, credential_hint,
                cert_subject, cert_issuer, cert_serial, cert_valid_from,
                cert_valid_until, updated_at, updated_by
         FROM ${ids.schema('sign')}.org_seal_config
         WHERE org_id = $1`,
        [orgA],
      )
    ).rows;
    expect(tokensAfter).toBe(tokensBefore);
    expect(scheduledAfter).toEqual(scheduledBefore);
    expect(sealAfter).toEqual(sealBefore);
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
        { kind: 'vault_seal_and_scheduled_send_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
