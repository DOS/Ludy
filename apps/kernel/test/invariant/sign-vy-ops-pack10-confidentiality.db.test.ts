// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL invariant test for Wave 52-3 / Wave 53-3 Pack #10
// api_keys_templates_and_messaging_health_pack (#14434, #14446):
//   - Owner/admin gated non-confidential aggregates from api_key_list(), template +
//     template_direct_link_enabled(t.id), template_catalog_source, and
//     messaging_settings + messaging_delivery (current Vietnam month).
//   - Strictly excludes hr_contract, meeting_minutes (retained_org_visible false or true,
//     even when the caller is in retained_reader_ids), prior-month rows, and cross-org rows.
//   - Confidential-only failed/unknown deliveries emit zero counts, zero cost_vnd, and zero
//     healthFlags (no side-channel flag leak).
//   - Decimal string cost_vnd arithmetic (0.1000 + 0.2000 = 0.3000) and zero secret/PII leaks
//     (API key names, prefixes, hashes, IDs; template titles, IDs, direct-link hashes;
//     catalog names, base URLs, key IDs, hints, ciphertext; SMS webhook URL, key ID, hint,
//     ciphertext; envelope IDs/titles; signer IDs/names/emails; provider_msg_id; error_code;
//     org/actor UUIDs).
//   - RBAC fail-closed for member, viewer, branch-scoped member, company MCP, member MCP,
//     member_vy agent, cross-org caller, cross-admin expectedOwnerUserId (403), and
//     null expectedOwnerUserId (409 ROUTINE_OWNER_INELIGIBLE).
//   - Optional stageTasks: true creates one generic zero-leak review task idempotently with
//     zero signing tokens minted, zero API keys revoked, and zero deliveries queued.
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

suite('sign.vy_ops Pack #10 RBAC, confidentiality & zero-leak invariants (#14446)', () => {
  const dbName = `ludy_inv_sign_pack10_14446_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      `INSERT INTO ${ids.schema('kernel')}.file (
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
      `INSERT INTO ${ids.schema('sign')}.envelope (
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
      `INSERT INTO ${ids.schema('sign')}.signer (
         org_id, envelope_id, name, email, role_label, routing_order, signer_role, status
       ) VALUES ($1, $2, $3, $4, 'Counterparty', 1, 'signer', 'pending')
       RETURNING id`,
      [targetOrgId, envelopeId, name, email],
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
      { ludy_app: 'inv-pack10-app-pw', ludy_worker: 'inv-pack10-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-pack10-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-pack10-worker-pw';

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
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'owner-a@inv-pack10.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'admin-a@inv-pack10.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'member-a@inv-pack10.test',
      name: 'Member A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'viewer-a@inv-pack10.test',
      name: 'Viewer A',
    });
    branchMemberA = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'branch-a@inv-pack10.test',
      name: 'Branch A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'owner-b@inv-pack10.test',
      name: 'Owner B',
    });
    // Distinct owner per org to stay well within org_create_per_day (5).
    ownerC = await upsertIdentity(appDb, {
      issuer: 'inv-sign-pack10-14446',
      subject: randomUUID(),
      email: 'owner-c@inv-pack10.test',
      name: 'Owner C',
    });

    ({ orgId: orgA } = await createOrg(app, browser(ownerA), 'Inv Sign Pack10 Org A'));
    ({ orgId: orgB } = await createOrg(app, browser(ownerB), 'Inv Sign Pack10 Org B'));
    ({ orgId: orgC } = await createOrg(app, browser(ownerC), 'Inv Sign Pack10 Org C'));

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

    const nowMs = Date.now();
    currentMonthKey = vnMonthKey(new Date(nowMs));
    const daysOffset = (d: number) => new Date(nowMs + d * 86_400_000);

    // 1. API keys across Org A and Org B.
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
        name: 'INV-KEY-ACTIVE-DRAFT',
        prefix: 'ludy_sk_invact001',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(120),
        revokedAt: null,
        lastUsedAt: daysOffset(-2),
        createdAt: daysOffset(-30),
      },
      {
        orgId: orgA,
        name: 'INV-KEY-EXPIRING-STALE',
        prefix: 'ludy_sk_invexp001',
        scopes: ['sign:read', 'sign:send'],
        expiresAt: daysOffset(10),
        revokedAt: null,
        lastUsedAt: null,
        createdAt: daysOffset(-120),
      },
      {
        orgId: orgA,
        name: 'INV-KEY-EXPIRED-UNREVOKED',
        prefix: 'ludy_sk_invold001',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(-5),
        revokedAt: null,
        lastUsedAt: daysOffset(-10),
        createdAt: daysOffset(-60),
      },
      {
        orgId: orgA,
        name: 'INV-KEY-REVOKED',
        prefix: 'ludy_sk_invrev001',
        scopes: ['sign:read', 'sign:draft'],
        expiresAt: daysOffset(120),
        revokedAt: daysOffset(-1),
        lastUsedAt: daysOffset(-5),
        createdAt: daysOffset(-40),
      },
      {
        orgId: orgB,
        name: 'INV-KEY-ORGB',
        prefix: 'ludy_sk_invorgb01',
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
        `INSERT INTO ${ids.schema('sign')}.api_key (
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

    // 2. Templates + direct link across Org A and Org B.
    const fileA = await seedFile(orgA, ownerA, 'inv-doc-a');
    const fileHrA = await seedFile(orgA, ownerA, 'inv-hr-a');
    const fileMinA = await seedFile(orgA, ownerA, 'inv-min-a');
    const fileB = await seedFile(orgB, ownerB, 'inv-doc-b');
    const fileHrC = await seedFile(orgC, ownerC, 'inv-hr-c');
    const fileMinC = await seedFile(orgC, ownerC, 'inv-min-c');
    secretTokens.push(fileA.id, fileHrA.id, fileMinA.id, fileB.id, fileHrC.id, fileMinC.id);

    const tplActiveDirect = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'INV-TPL-ACTIVE-DIRECT', 'sequential', $2, $3, $4, $5, 'passed', 2, 'active', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.template_role (org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode)
       VALUES ($1, $2, 'signer_1', 'signer', 'Signer', 1, 'link')`,
      [orgA, tplActiveDirect],
    );
    const dlSha = randomSha256();
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.template_direct_link (org_id, template_id, token_sha256, enabled, created_by)
       VALUES ($1, $2, $3, true, $4)`,
      [orgA, tplActiveDirect, dlSha, ownerA],
    );
    secretTokens.push(tplActiveDirect, 'INV-TPL-ACTIVE-DIRECT', dlSha);

    const tplDraftPending = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'INV-TPL-DRAFT-PENDING', 'parallel', $2, $3, $4, $5, 'pending', NULL, 'draft', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const tplDraftFailed = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'INV-TPL-DRAFT-FAILED', 'parallel', $2, $3, $4, $5, 'failed', NULL, 'draft', $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const tplArchivedFailed = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, archived_at, archived_by, created_by
         ) VALUES ($1, 'INV-TPL-ARCHIVED-FAILED', 'parallel', $2, $3, $4, $5, 'failed', NULL, 'archived', now(), $6, $6)
         RETURNING id`,
        [orgA, fileA.id, fileA.storageKey, fileA.generation, fileA.sha256, ownerA],
      )
    ).rows[0]!.id;
    const tplOrgB = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ${ids.schema('sign')}.template (
           org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256,
           inspect_status, page_count, status, created_by
         ) VALUES ($1, 'INV-TPL-ORGB', 'parallel', $2, $3, $4, $5, 'failed', NULL, 'draft', $6)
         RETURNING id`,
        [orgB, fileB.id, fileB.storageKey, fileB.generation, fileB.sha256, ownerB],
      )
    ).rows[0]!.id;
    secretTokens.push(
      tplDraftPending,
      'INV-TPL-DRAFT-PENDING',
      tplDraftFailed,
      'INV-TPL-DRAFT-FAILED',
      tplArchivedFailed,
      'INV-TPL-ARCHIVED-FAILED',
      tplOrgB,
      'INV-TPL-ORGB',
    );

    // 3. Template catalog sources across Org A, Org B, and Org C (keyless enabled public catalog).
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.template_catalog_source (
         org_id, name, base_url, enabled, credential_key_id, credential_ciphertext, credential_hint, created_by
       ) VALUES
       ($1, 'INV-CATALOG-OK', 'https://inv-catalog-ok.secret.example/v1', true, 'inv-cat-key-1', decode('01020304', 'hex'), 'cat****1234', $2),
       ($1, 'INV-CATALOG-NO-CRED-ON', 'https://inv-catalog-nocred.secret.example/v1', true, NULL, NULL, NULL, $2),
       ($1, 'INV-CATALOG-NO-CRED-OFF', 'https://inv-catalog-off.secret.example/v1', false, NULL, NULL, NULL, $2),
       ($3, 'INV-CATALOG-ORGB', 'https://inv-catalog-orgb.secret.example/v1', true, NULL, NULL, NULL, $4),
       ($5, 'INV-CATALOG-ORGC-PUBLIC', 'https://inv-catalog-orgc.secret.example/v1', true, NULL, NULL, NULL, $6),
       ($5, 'INV-CATALOG-ORGC-OFF', 'https://inv-catalog-orgc-off.secret.example/v1', false, NULL, NULL, NULL, $6)`,
      [orgA, ownerA, orgB, ownerB, orgC, ownerC],
    );
    secretTokens.push(
      'INV-CATALOG-OK',
      'https://inv-catalog-ok.secret.example/v1',
      'inv-cat-key-1',
      'cat****1234',
      'INV-CATALOG-NO-CRED-ON',
      'https://inv-catalog-nocred.secret.example/v1',
      'INV-CATALOG-NO-CRED-OFF',
      'https://inv-catalog-off.secret.example/v1',
      'INV-CATALOG-ORGB',
      'https://inv-catalog-orgb.secret.example/v1',
      'INV-CATALOG-ORGC-PUBLIC',
      'https://inv-catalog-orgc.secret.example/v1',
      'INV-CATALOG-ORGC-OFF',
      'https://inv-catalog-orgc-off.secret.example/v1',
    );

    // 4. Messaging settings + deliveries across Org A, Org B, and confidential-only Org C.
    await adminPool.query(
      `INSERT INTO ${ids.schema('sign')}.messaging_settings (
         org_id, zns_enabled, sms_enabled, zns_monthly_cap_vnd,
         sms_webhook_url, sms_credential_key_id, sms_credential_ciphertext, sms_credential_hint,
         sms_monthly_cap, updated_by
       ) VALUES (
         $1, true, true, 500000.0000,
         'https://inv-sms-gw.secret.example/send', 'inv-sms-key-1', decode('deadbeef', 'hex'), 'sms****9876',
         100, $2
       )`,
      [orgA, ownerA],
    );
    secretTokens.push(
      'https://inv-sms-gw.secret.example/send',
      'inv-sms-key-1',
      'sms****9876',
      'deadbeef',
      '01020304',
    );

    const envStandalone = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-ENV-STANDALONE',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileA,
    });
    const envQuote = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-ENV-QUOTE',
      status: 'sent',
      sourceKind: 'crm_quote',
      file: fileA,
    });
    const envHr = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-ENV-HR',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrA,
    });
    const envMinHidden = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-ENV-MIN-HIDDEN',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: false,
    });
    const envMinVisible = await seedEnvelope({
      orgId: orgA,
      userId: ownerA,
      title: 'INV-ENV-MIN-VISIBLE',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinA,
      retainedOrgVisible: true,
    });
    const envOrgB = await seedEnvelope({
      orgId: orgB,
      userId: ownerB,
      title: 'INV-ENV-ORGB',
      status: 'sent',
      sourceKind: 'standalone',
      file: fileB,
    });
    const envOrgCHr = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ENV-ORGC-HR',
      status: 'sent',
      sourceKind: 'hr_contract',
      file: fileHrC,
    });
    const envOrgCMinHidden = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ENV-ORGC-MIN-HIDDEN',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: false,
    });
    const envOrgCMinVisible = await seedEnvelope({
      orgId: orgC,
      userId: ownerC,
      title: 'INV-ENV-ORGC-MIN-VISIBLE',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      file: fileMinC,
      retainedOrgVisible: true,
    });

    const sStandalone = await seedSigner(orgA, envStandalone, 'Inv Signer One', 'inv-s1@example.test');
    const sQuote = await seedSigner(orgA, envQuote, 'Inv Signer Two', 'inv-s2@example.test');
    const sHr = await seedSigner(orgA, envHr, 'Inv HR Signer', 'inv-hr@example.test');
    const sMinH = await seedSigner(orgA, envMinHidden, 'Inv MinH Signer', 'inv-minh@example.test');
    const sMinV = await seedSigner(orgA, envMinVisible, 'Inv MinV Signer', 'inv-minv@example.test');
    const sOrgB = await seedSigner(orgB, envOrgB, 'Inv OrgB Signer', 'inv-orgb@example.test');
    const sOrgCHr = await seedSigner(orgC, envOrgCHr, 'Inv OrgC HR', 'inv-orgc-hr@example.test');
    const sOrgCMinH = await seedSigner(orgC, envOrgCMinHidden, 'Inv OrgC MinH', 'inv-orgc-minh@example.test');
    const sOrgCMinV = await seedSigner(orgC, envOrgCMinVisible, 'Inv OrgC MinV', 'inv-orgc-minv@example.test');

    secretTokens.push(
      envStandalone,
      'INV-ENV-STANDALONE',
      envQuote,
      'INV-ENV-QUOTE',
      envHr,
      'INV-ENV-HR',
      envMinHidden,
      'INV-ENV-MIN-HIDDEN',
      envMinVisible,
      'INV-ENV-MIN-VISIBLE',
      envOrgB,
      'INV-ENV-ORGB',
      envOrgCHr,
      'INV-ENV-ORGC-HR',
      envOrgCMinHidden,
      'INV-ENV-ORGC-MIN-HIDDEN',
      envOrgCMinVisible,
      'INV-ENV-ORGC-MIN-VISIBLE',
      sStandalone,
      sQuote,
      sHr,
      sMinH,
      sMinV,
      sOrgB,
      sOrgCHr,
      sOrgCMinH,
      sOrgCMinV,
      'Inv Signer One',
      'Inv Signer Two',
      'Inv HR Signer',
      'Inv MinH Signer',
      'Inv MinV Signer',
      'Inv OrgB Signer',
      'Inv OrgC HR',
      'Inv OrgC MinH',
      'Inv OrgC MinV',
      'inv-s1@example.test',
      'inv-s2@example.test',
      'inv-hr@example.test',
      'inv-minh@example.test',
      'inv-minv@example.test',
      'inv-orgb@example.test',
      'inv-orgc-hr@example.test',
      'inv-orgc-minh@example.test',
      'inv-orgc-minv@example.test',
      'INV-PROVIDER-MSG-SECRET-1',
      'INV-ERR-SECRET-TIMEOUT',
      '99999',
      '88888',
      '77777',
      '66666',
      '55555',
      '44444',
      '33333',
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
      createdBy: string;
    }> = [
      // Org A included non-confidential current month (0.1000 + 0.2000 = 0.3000 exact decimal string).
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '0.1000', status: 'sent', providerMsgId: 'INV-PROVIDER-MSG-SECRET-1', errorCode: null, createdBy: ownerA },
      { orgId: orgA, envId: envQuote, signerId: sQuote, channel: 'zns', kind: 'invite', monthKey: currentMonthKey, costVnd: '0.2000', status: 'sent', providerMsgId: null, errorCode: null, createdBy: ownerA },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '250.0000', status: 'failed', providerMsgId: null, errorCode: 'INV-ERR-SECRET-TIMEOUT', createdBy: ownerA },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'sms', kind: 'otp', monthKey: currentMonthKey, costVnd: '350.2500', status: 'unknown', providerMsgId: null, errorCode: 'INV-ERR-SECRET-TIMEOUT', createdBy: ownerA },
      // Org A excluded: hr_contract, meeting_minutes (hidden + visible), prior month.
      { orgId: orgA, envId: envHr, signerId: sHr, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '99999.0000', status: 'sent', providerMsgId: null, errorCode: null, createdBy: ownerA },
      { orgId: orgA, envId: envMinHidden, signerId: sMinH, channel: 'sms', kind: 'otp', monthKey: currentMonthKey, costVnd: '77777.0000', status: 'failed', providerMsgId: null, errorCode: null, createdBy: ownerA },
      { orgId: orgA, envId: envMinVisible, signerId: sMinV, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '55555.0000', status: 'unknown', providerMsgId: null, errorCode: null, createdBy: ownerA },
      { orgId: orgA, envId: envStandalone, signerId: sStandalone, channel: 'zns', kind: 'otp', monthKey: '2020-01', costVnd: '11111.0000', status: 'sent', providerMsgId: null, errorCode: null, createdBy: ownerA },
      // Cross-org Org B non-confidential row (must never leak into Org A).
      { orgId: orgB, envId: envOrgB, signerId: sOrgB, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '44444.0000', status: 'sent', providerMsgId: null, errorCode: null, createdBy: ownerB },
      // Org C confidential-only failed/unknown rows (must emit zero counts, zero costs, and zero health flags).
      { orgId: orgC, envId: envOrgCHr, signerId: sOrgCHr, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '66666.0000', status: 'failed', providerMsgId: null, errorCode: 'INV-ERR-SECRET-TIMEOUT', createdBy: ownerC },
      { orgId: orgC, envId: envOrgCMinHidden, signerId: sOrgCMinH, channel: 'sms', kind: 'otp', monthKey: currentMonthKey, costVnd: '88888.0000', status: 'unknown', providerMsgId: null, errorCode: 'INV-ERR-SECRET-TIMEOUT', createdBy: ownerC },
      { orgId: orgC, envId: envOrgCMinVisible, signerId: sOrgCMinV, channel: 'zns', kind: 'otp', monthKey: currentMonthKey, costVnd: '33333.0000', status: 'failed', providerMsgId: null, errorCode: 'INV-ERR-SECRET-TIMEOUT', createdBy: ownerC },
    ];
    for (const d of deliveries) {
      await adminPool.query(
        `INSERT INTO ${ids.schema('sign')}.messaging_delivery (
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
          d.createdBy,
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

  it('excludes hr_contract, meeting_minutes, retained_org_visible=false, prior-month, and cross-org rows with zero secret/PII leaks', async () => {
    const readiness = await app.query<SignVyOpsReadinessResult>(
      SIGN_VY_OPS_READINESS_QUERY,
      {},
      { actor: browser(ownerA), orgId: orgA },
    );
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.appEnabled).toBe(true);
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

    const allActorAndOrgIds = [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC];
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
          sendScopeEnabledCount: 1,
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
          missingCredentialCount: 1,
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
      for (const id of allActorAndOrgIds) {
        expect(serialized).not.toContain(id);
      }
    }
  });

  it('emits zero counts, zero costs, and zero warning flags for confidential-only deliveries and keyless public catalogs', async () => {
    const res = await app.execute<SignVyOpsDispatchResult>(
      SIGN_VY_OPS_DISPATCH_COMMAND,
      { kind: 'api_keys_templates_and_messaging_health_pack', language: 'en', stageTasks: false },
      { actor: browser(ownerC), orgId: orgC },
    );
    expect(res.pack.kind).toBe('api_keys_templates_and_messaging_health_pack');
    if (res.pack.kind === 'api_keys_templates_and_messaging_health_pack') {
      expect(res.pack.templateCatalog).toEqual({
        totalCount: 2,
        enabledCount: 1,
        disabledCount: 1,
        missingCredentialCount: 1,
      });
      expect(res.pack.messaging).toEqual({
        monthKey: currentMonthKey,
        znsEnabled: false,
        smsEnabled: false,
        znsMonthlyCapVnd: '0.0000',
        smsMonthlyCap: 0,
        totalDeliveriesCount: 0,
        totalCostVnd: '0.0000',
        spentCostVnd: '0.0000',
        zns: {
          totalCount: 0,
          statusCounts: { queued: 0, claimed: 0, sent: 0, failed: 0, unknown: 0 },
          totalCostVnd: '0.0000',
          spentCostVnd: '0.0000',
        },
        sms: {
          totalCount: 0,
          statusCounts: { queued: 0, claimed: 0, sent: 0, failed: 0, unknown: 0 },
          totalCostVnd: '0.0000',
          spentCostVnd: '0.0000',
        },
      });
      expect(res.pack.healthFlags).toEqual([]);
    }
    const serialized = JSON.stringify(res);
    for (const secret of secretTokens) {
      expect(serialized).not.toContain(secret);
    }
    for (const id of [ownerA, adminA, memberA, viewerA, branchMemberA, ownerB, ownerC, orgA, orgB, orgC]) {
      expect(serialized).not.toContain(id);
    }
  });

  it('fails closed for non-admin, viewer, branch-scoped, MCP, agent, cross-org, cross-admin, and null-owner callers', async () => {
    await expect(
      app.execute(
        SIGN_VY_OPS_DISPATCH_COMMAND,
        { kind: 'api_keys_templates_and_messaging_health_pack', language: 'en' },
        { actor: browser(ownerB), orgId: orgA },
      ),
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

  it('stages strictly one generic zero-leak task idempotently with zero token mints, key revokes, or deliveries', async () => {
    const tokensBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.signing_token WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const revokedBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.api_key WHERE org_id = $1 AND revoked_at IS NOT NULL`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const deliveriesBefore = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.messaging_delivery WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;

    const idemKey = `inv-sign-pack10-${randomUUID().slice(0, 12)}`;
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
        `SELECT title, description FROM ${ids.schema('kernel')}.task WHERE org_id = $1 AND id = $2`,
        [orgA, first.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    expect(taskRow.title).toBe('Review eSign operations pack (admin only)');
    expect(taskRow.description).toBe(
      'A non-confidential eSign operations pack is ready for owner or admin review inside the eSign app. Envelope IDs, titles, counts, and amounts are omitted from shared tasks.',
    );
    for (const secret of secretTokens) {
      expect(taskRow.title).not.toContain(secret);
      expect(taskRow.description).not.toContain(secret);
    }
    for (const agg of ['600.5500', '350.5500', '250.3000', '350.2500', '0.3000', '500000.0000']) {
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
    const revokedAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.api_key WHERE org_id = $1 AND revoked_at IS NOT NULL`,
        [orgA],
      )
    ).rows[0]!.cnt;
    const deliveriesAfter = (
      await adminPool!.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ${ids.schema('sign')}.messaging_delivery WHERE org_id = $1`,
        [orgA],
      )
    ).rows[0]!.cnt;
    expect(tokensAfter).toBe(tokensBefore);
    expect(revokedAfter).toBe(revokedBefore);
    expect(deliveriesAfter).toBe(deliveriesBefore);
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
        { kind: 'api_keys_templates_and_messaging_health_pack' },
        { actor: browser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
