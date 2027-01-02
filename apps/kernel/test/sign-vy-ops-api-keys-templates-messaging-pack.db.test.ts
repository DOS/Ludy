// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL integration tests for Wave 52-3 sign.vy_ops.dispatch api_keys_templates_and_messaging_health_pack (#14434):
// - Verifies read-only owner/admin gated aggregates from ludy_sign.api_key_list(), ludy_sign.template +
//   ludy_sign.template_direct_link_enabled(t.id), ludy_sign.template_catalog_source, and
//   ludy_sign.messaging_settings + ludy_sign.messaging_delivery (current VN month).
// - Verifies strict INNER JOIN ludy_sign.envelope confidentiality exclusions (hr_contract, meeting_minutes
//   with retained_org_visible false or true, and cross-org rows) even for owners/admins.
// - Verifies decimal.js decimal-string cost_vnd totals (0.1000 + 0.2000 = 0.3000) and zero secret/PII leaks
//   (key names, prefixes, hashes, template titles, catalog names/URLs/hints/ciphertext, SMS webhook URL,
//   provider_msg_id, error_code, signer emails, UUIDs, or org IDs).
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

function vnMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? now.toISOString().slice(0, 4);
  const month = parts.find((p) => p.type === 'month')?.value ?? now.toISOString().slice(5, 7);
  return `${year}-${month}`;
}

function randomSha256(): string {
  return randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
}

suite('sign.vy_ops.dispatch api_keys_templates_and_messaging_health_pack DB integration (#14434)', () => {
  const dbName = `ludy_sign_vy_atm_14434_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let currentMonthKey = '';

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
    const sha256 = randomSha256();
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
    status: 'sent' | 'completed';
    sourceKind: 'crm_quote' | 'standalone' | 'hr_contract' | 'meeting_minutes';
    file: SeededFile;
    retainedOrgVisible?: boolean | null;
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
         now(), $15, $16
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
        isCompleted ? randomSha256() : null,
        isMinutes && isCompleted ? (opts.retainedOrgVisible ?? false) : (opts.retainedOrgVisible ?? null),
        isMinutes && isCompleted ? [opts.userId] : null,
        isCompleted ? new Date() : null,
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

  beforeAll(async () => {
    await createTestDatabase(ADMIN!, dbName);
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'atm-app-pw', ludy_worker: 'atm-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'atm-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'atm-worker-pw';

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
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'owner-a@atm-14434.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'admin-a@atm-14434.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'member-a@atm-14434.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'viewer-a@atm-14434.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'branch-a@atm-14434.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vy-atm-14434',
      subject: randomUUID(),
      email: 'owner-b@atm-14434.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Sign Vy ATM Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Sign Vy ATM Org B'));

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

    const nowMs = Date.now();
    currentMonthKey = vnMonthKey(new Date(nowMs));
    const daysOffset = (d: number) => new Date(nowMs + d * 86_400_000);

    // 1. Seed API keys (Org A + Org B)
    const keysToSeed: Array<{
      orgId: string;
      name: string;
      prefix: string;
      scopes: string[];
      expiresAt: Date | null;
      revokedAt: Date | null;
      lastUsedAt: Date | null;
      createdAt: Date;
    }> = [
      {
        orgId: orgA,
        name: 'SECRET-KEY-ACTIVE-DRAFT',
        prefix: 'ludy_sk_active001',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(120),
        revokedAt: null,
        lastUsedAt: daysOffset(-2),
        createdAt: daysOffset(-30),
      },
      {
        orgId: orgA,
        name: 'SECRET-KEY-EXPIRING-STALE',
        prefix: 'ludy_sk_exp30d001',
        scopes: ['sign:read'],
        expiresAt: daysOffset(10),
        revokedAt: null,
        lastUsedAt: null,
        createdAt: daysOffset(-120),
      },
      {
        orgId: orgA,
        name: 'SECRET-KEY-EXPIRED-UNREVOKED',
        prefix: 'ludy_sk_expired01',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(-5),
        revokedAt: null,
        lastUsedAt: daysOffset(-10),
        createdAt: daysOffset(-60),
      },
      {
        orgId: orgA,
        name: 'SECRET-KEY-REVOKED',
        prefix: 'ludy_sk_revoked01',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(120),
        revokedAt: daysOffset(-1),
        lastUsedAt: daysOffset(-5),
        createdAt: daysOffset(-40),
      },
      {
        orgId: orgB,
        name: 'SECRET-KEY-ORGB',
        prefix: 'ludy_sk_orgb00001',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(10),
        revokedAt: null,
        lastUsedAt: null,
        createdAt: daysOffset(-120),
      },
    ];
    for (const k of keysToSeed) {
      const sha = randomSha256();
      const inserted = await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.api_key (
           org_id, name, key_prefix, key_sha256, scopes, created_by, expires_at, revoked_at, last_used_at, created_at
         ) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          k.orgId,
          k.name,
          k.prefix,
          sha,
          k.scopes,
          k.orgId === orgA ? ownerA : ownerB,
          k.expiresAt,
          k.revokedAt,
          k.lastUsedAt,
          k.createdAt,
        ],
      );
      secretTokens.push(inserted.rows[0]!.id, k.name, k.prefix, sha);
    }

    // 2. Seed templates + direct link (Org A)
    const fileA = await seedFile(orgA, ownerA, 'doc-a');
    const fileHrA = await seedFile(orgA, ownerA, 'hr-a');
    const fileMinA = await seedFile(orgA, ownerA, 'min-a');
    const fileB = await seedFile(orgB, ownerB, 'doc-b');
    secretTokens.push(fileA.id, fileHrA.id, fileMinA.id, fileB.id);

    const tplActiveDirect = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'SECRET-TPL-ACTIVE-DIRECT', 'sequential', $2, $3, $4, $5, 'passed', 2, 'active', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_sign.template_role (org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode)
       VALUES ($1, $2, 'signer_1', 'signer', 'Signer', 1, 'link')`,
      [orgA, tplActiveDirect],
    );
    const dlSha = randomSha256();
    await adminPool.query(
      `INSERT INTO ludy_sign.template_direct_link (org_id, template_id, token_sha256, enabled, created_by)
       VALUES ($1, $2, $3, true, $4)`,
      [orgA, tplActiveDirect, dlSha, ownerA],
    );
    secretTokens.push(tplActiveDirect, 'SECRET-TPL-ACTIVE-DIRECT', dlSha);

    const tplDraftPending = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'SECRET-TPL-DRAFT-PENDING', 'parallel', $2, $3, $4, $5, 'pending', NULL, 'draft', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const tplDraftFailed = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'SECRET-TPL-DRAFT-FAILED', 'parallel', $2, $3, $4, $5, 'failed', NULL, 'draft', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const tplArchivedFailed = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, archived_at, archived_by, created_by
         ) VALUES ($1, 'SECRET-TPL-ARCHIVED-FAILED', 'parallel', $2, $3, $4, $5, 'failed', NULL, 'archived', now(), $6, $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    secretTokens.push(
      tplDraftPending,
      'SECRET-TPL-DRAFT-PENDING',
      tplDraftFailed,
      'SECRET-TPL-DRAFT-FAILED',
      tplArchivedFailed,
      'SECRET-TPL-ARCHIVED-FAILED',
    );

    // 3. Seed template catalog sources (Org A + Org B)
    await adminPool.query(
      `INSERT INTO ludy_sign.template_catalog_source (
         org_id, name, base_url, enabled, credential_key_id, credential_ciphertext, credential_hint, created_by
       ) VALUES
       ($1, 'SECRET-CATALOG-OK', 'https://catalog-ok.secret.example/v1', true, 'cat-key-1', decode('01020304', 'hex'), 'cat****1234', $2),
       ($1, 'SECRET-CATALOG-NO-CRED-ON', 'https://catalog-nocred.secret.example/v1', true, NULL, NULL, NULL, $2),
       ($1, 'SECRET-CATALOG-NO-CRED-OFF', 'https://catalog-off.secret.example/v1', false, NULL, NULL, NULL, $2),
       ($3, 'SECRET-CATALOG-ORGB', 'https://catalog-orgb.secret.example/v1', true, NULL, NULL, NULL, $4)`,
      [orgA, ownerA, orgB, ownerB],
    );
    secretTokens.push(
      'SECRET-CATALOG-OK',
      'https://catalog-ok.secret.example/v1',
      'cat-key-1',
      'cat****1234',
      'SECRET-CATALOG-NO-CRED-ON',
      'https://catalog-nocred.secret.example/v1',
      'SECRET-CATALOG-NO-CRED-OFF',
      'https://catalog-off.secret.example/v1',
      'SECRET-CATALOG-ORGB',
      'https://catalog-orgb.secret.example/v1',
    );

    // 4. Seed messaging settings + deliveries (Org A + Org B)
    await adminPool.query(
      `INSERT INTO ludy_sign.messaging_settings (
         org_id, zns_enabled, sms_enabled, zns_monthly_cap_vnd,
         sms_webhook_url, sms_credential_key_id, sms_credential_ciphertext, sms_credential_hint,
         sms_monthly_cap, updated_by
       ) VALUES (
         $1, true, true, 500000.0000,
         'https://sms-gw.secret.example/send', 'sms-key-1', decode('deadbeef', 'hex'), 'sms****9876',
         100, $2
       )`,
      [orgA, ownerA],
    );
    secretTokens.push(
      'https://sms-gw.secret.example/send',
      'sms-key-1',
      'sms****9876',
    );

    const envStandalone = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ENV-STANDALONE',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
    });
    const envQuote = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ENV-QUOTE',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    const envHr = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ENV-HR',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    const envMinHidden = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ENV-MIN-HIDDEN',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
    });
    const envMinVisible = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'SECRET-ENV-MIN-VISIBLE',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
    });
    const envOrgB = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'SECRET-ENV-ORGB',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileB,
    });

    const sStandalone = await seedSigner(orgA, envStandalone, 'Secret Signer One', 'secret-s1@example.test');
    const sQuote = await seedSigner(orgA, envQuote, 'Secret Signer Two', 'secret-s2@example.test');
    const sHr = await seedSigner(orgA, envHr, 'Secret HR Signer', 'secret-hr@example.test');
    const sMinH = await seedSigner(orgA, envMinHidden, 'Secret MinH Signer', 'secret-minh@example.test');
    const sMinV = await seedSigner(orgA, envMinVisible, 'Secret MinV Signer', 'secret-minv@example.test');
    const sOrgB = await seedSigner(orgB, envOrgB, 'Secret OrgB Signer', 'secret-orgb@example.test');

    secretTokens.push(
      envStandalone,
      'SECRET-ENV-STANDALONE',
      envQuote,
      'SECRET-ENV-QUOTE',
      envHr,
      'SECRET-ENV-HR',
      envMinHidden,
      'SECRET-ENV-MIN-HIDDEN',
      envMinVisible,
      'SECRET-ENV-MIN-VISIBLE',
      envOrgB,
      'SECRET-ENV-ORGB',
      sStandalone,
      sQuote,
      sHr,
      sMinH,
      sMinV,
      sOrgB,
      'secret-s1@example.test',
      'secret-s2@example.test',
      'secret-hr@example.test',
      'secret-minh@example.test',
      'secret-minv@example.test',
      'secret-orgb@example.test',
      'PROVIDER-MSG-SECRET-1',
      'ERR-SECRET-TIMEOUT',
      '99999',
      '77777',
      '55555',
      '44444',
      '11111',
    );

    const deliveries: Array<{
      orgId: string;
      envId: string;
      signerId: string;
      channel: 'zns' | 'sms';
      kind: 'otp' | 'invite';
      monthKey: string;
      costVnd: string;
      status: 'sent' | 'failed' | 'unknown';
      providerMsgId: string | null;
      errorCode: string | null;
    }> = [
      // Included non-confidential current month (0.1000 + 0.2000 = 0.3000 exact decimal string)
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '0.1000', status: 'sent', providerMsgId: 'PROVIDER-MSG-SECRET-1', errorCode: null },
      { orgId: orgA, envId: envQuote, signerId: sQuote, channel: 'zns', kind: 'invite', monthKey: currentMonthKey, costVnd: '0.2000', status: 'sent', providerMsgId: null, errorCode: null },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '250.0000', status: 'failed', providerMsgId: null, errorCode: 'ERR-SECRET-TIMEOUT' },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'sms', kind: 'otp', monthKey: currentMonthKey, costVnd: '350.2500', status: 'unknown', providerMsgId: null, errorCode: 'ERR-SECRET-TIMEOUT' },
      // Excluded: hr_contract, meeting_minutes (hidden + visible), prior month, cross-org
      { orgId: orgA, envId: envHr, signerId: sHr, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '99999.0000', status: 'sent', providerMsgId: null, errorCode: null },
      { orgId: orgA, envId: envMinHidden, signerId: sMinH, channel: 'sms', kind: 'otp', monthKey: currentMonthKey, costVnd: '77777.0000', status: 'failed', providerMsgId: null, errorCode: null },
      { orgId: orgA, envId: envMinVisible, signerId: sMinV, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '55555.0000', status: 'unknown', providerMsgId: null, errorCode: null },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: '2020-01', costVnd: '11111.0000', status: 'sent', providerMsgId: null, errorCode: null },
      { orgId: orgB, envId: envOrgB, signerId: sOrgB, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '44444.0000', status: 'sent', providerMsgId: null, errorCode: null },
    ];
    for (const d of deliveries) {
      await adminPool.query(
        `INSERT INTO ludy_sign.messaging_delivery (
           org_id, envelope_id, signer_id, channel, kind, month_key, cost_vnd, status, provider_msg_id, error_code, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::numeric(20,4), $8, $9, $10, $11)`,
        [
          d.orgId,
          d.envId,
          d.signerId,
          d.channel,
          d.kind,
          d.monthKey,
          d.costVnd,
          d.status,
          d.providerMsgId,
          d.errorCode,
          d.orgId === orgA ? ownerA : ownerB,
        ],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('returns exact non-confidential aggregates with decimal string cost_vnd totals and zero secret/PII leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.supportedPacks).toHaveLength(10);
    expect(readiness.supportedPacks).toContain('api_keys_templates_and_messaging_health_pack');

    const ownerRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'api_keys_templates_and_messaging_health_pack', language: 'vi', stageTasks: false },
      { actor: browser(ownerA), orgId: orgA },
    );
    const adminRes = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'api_keys_templates_and_messaging_health_pack', language: 'en', stageTasks: false },
      { actor: browser(adminA), orgId: orgA },
    );

    for (const res of [ownerRes, adminRes]) {
      expect(res.pack.kind).toBe('api_keys_templates_and_messaging_health_pack');
      if (res.pack.kind === 'api_keys_templates_and_messaging_health_pack') {
        expect(res.pack.apiKeys).toEqual({
          activeCount: 2,
          expiringWithin30dCount: 1,
          expiredNotRevokedCount: 1,
          staleUnused90dCount: 1,
          revokedCount: 1,
          draftScopeEnabledCount: 1,
        });
        expect(res.pack.templates).toEqual({
          activeCount: 1,
          draftCount: 2,
          archivedCount: 1,
          pendingInspectCount: 1,
          failedInspectCount: 1,
          directLinkEnabledCount: 1,
        });
        expect(res.pack.templateCatalog).toEqual({
          totalCount: 3,
          enabledCount: 2,
          disabledCount: 1,
          missingCredentialCount: 2,
        });
        expect(res.pack.messaging).toEqual({
          monthKey: currentMonthKey,
          znsEnabled: true,
          smsEnabled: true,
          znsMonthlyCapVnd: '500000.0000',
          smsMonthlyCap: 100,
          totalDeliveriesCount: 4,
          totalCostVnd: '600.5500',
          spentCostVnd: '350.5500',
          zns: {
            totalCount: 3,
            statusCounts: { queued: 0, claimed: 0, sent: 2, failed: 1, unknown: 0 },
            totalCostVnd: '250.3000',
            spentCostVnd: '0.3000',
          },
          sms: {
            totalCount: 1,
            statusCounts: { queued: 0, claimed: 0, sent: 0, failed: 0, unknown: 1 },
            totalCostVnd: '350.2500',
            spentCostVnd: '350.2500',
          },
        });
        expect(res.pack.healthFlags).toEqual([
          'api_key_expired_not_revoked',
          'api_key_expiring_30d',
          'api_key_stale_unused_90d',
          'template_failed_inspect',
          'template_pending_inspect',
          'template_catalog_missing_credential',
          'messaging_zns_enabled',
          'messaging_sms_enabled',
          'messaging_delivery_failed',
          'messaging_delivery_unknown',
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
          { kind: 'api_keys_templates_and_messaging_health_pack', language: 'en' },
          { actor, orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'api_keys_templates_and_messaging_health_pack', expectedOwnerUserId: ownerB },
        { actor: browser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'api_keys_templates_and_messaging_health_pack', expectedOwnerUserId: null },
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
      vyRt.execute(SIGN_VY_OPS_DISPATCH_COMMAND, { kind: 'api_keys_templates_and_messaging_health_pack' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('stages strictly one generic zero-leak review task idempotently and mints zero signing tokens', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `sign-vy-atm-${randomUUID().slice(0, 12)}`;
    const first = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'api_keys_templates_and_messaging_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
      { actor: browser(adminA), orgId: orgA, idempotencyKey: idemKey },
    );
    const second = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'api_keys_templates_and_messaging_health_pack', stageTasks: true, language: 'en', idempotencyKey: idemKey },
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
        { kind: 'api_keys_templates_and_messaging_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
