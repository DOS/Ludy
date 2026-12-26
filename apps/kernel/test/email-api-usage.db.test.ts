// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1 observability dashboard DB + RPC integration tests on PostgreSQL 17 (#10559):
// 1) Enforces owner/admin RBAC (member/viewer receive FORBIDDEN on both Runtime.query and HTTP RPC).
// 2) Reads today's UTC counter via ludy_email.api_daily_usage_today() and api_daily_send_cap (default 1000, updated inline).
// 3) Strictly isolates 30-day counts and paginated message log to org_id = ctx.orgId AND source = 'email.api_v1'
//    (excludes cross-org rows, >30-day rows, and same-org hr.*/sign.*/finance.*/email.campaign/auth.*/email.api_v1.doi rows).
// 4) Applies server-side recipient masking (never returns raw to_address, subject, or payload).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_API_USAGE_DEFAULT_CAP,
  EMAIL_API_USAGE_WINDOW_DAYS,
  zEmailApiUsageOverviewInput,
  type EmailApiUsageOverviewResult,
  type EmailMessageStatus,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries, maskApiRecipientEmail } from '@ludy/mod-email';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
const JWT_SECRET = 'email-api-usage-test-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;

const MESSAGE_ITEM_KEYS = [
  'attempts',
  'createdAt',
  'errorCode',
  'id',
  'recipientMasked',
  'sentAt',
  'status',
  'templateKey',
  'updatedAt',
];

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

describe('maskApiRecipientEmail & zEmailApiUsageOverviewInput (#10559)', () => {
  it('deterministically masks email local parts and returns null for empty or malformed values', () => {
    expect(maskApiRecipientEmail('a@example.test')).toBe('a***@example.test');
    expect(maskApiRecipientEmail('ab@example.test')).toBe('a***@example.test');
    expect(maskApiRecipientEmail('alice@example.test')).toBe('a***e@example.test');
    expect(maskApiRecipientEmail('  alice.secret@example.test  ')).toBe('a***t@example.test');
    expect(maskApiRecipientEmail(null)).toBeNull();
    expect(maskApiRecipientEmail('')).toBeNull();
    expect(maskApiRecipientEmail('   ')).toBeNull();
    expect(maskApiRecipientEmail('no-at-sign')).toBeNull();
    expect(maskApiRecipientEmail('@example.test')).toBeNull();
    expect(maskApiRecipientEmail('alice@')).toBeNull();
    expect(maskApiRecipientEmail('a@b@c.test')).toBeNull();
    expect(maskApiRecipientEmail('alice bob@example.test')).toBeNull();
  });

  it('enforces bounded limit/offset and rejects unknown input keys such as source', () => {
    expect(zEmailApiUsageOverviewInput.parse({})).toEqual({ limit: 20, offset: 0 });
    expect(zEmailApiUsageOverviewInput.safeParse({ status: 'bounced', limit: 50, offset: 1000 }).success).toBe(true);
    expect(zEmailApiUsageOverviewInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(zEmailApiUsageOverviewInput.safeParse({ limit: 51 }).success).toBe(false);
    expect(zEmailApiUsageOverviewInput.safeParse({ offset: -1 }).success).toBe(false);
    expect(zEmailApiUsageOverviewInput.safeParse({ offset: 1001 }).success).toBe(false);
    expect(zEmailApiUsageOverviewInput.safeParse({ status: 'bogus' }).success).toBe(false);
    expect(zEmailApiUsageOverviewInput.safeParse({ source: 'hr.payslip.send' }).success).toBe(false);
  });
});

SUITE('email.api_usage.overview DB + RPC integration (#10559)', () => {
  const dbName = `ludy_test_email_api_usage_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let api: Runtime;
  let vault: CredentialVault;
  let httpApp: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  }

  async function seedUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const subject = `sub-${tag}`;
    const email = `${tag}@example.test`;
    const session = randomUUID();
    const userId = await upsertIdentity(db, {
      issuer: JWT_ISSUER,
      subject,
      email,
      name: `User ${label}`,
    });
    return { userId, subject, email, session };
  }

  async function tokenFor(who: { subject: string; email: string; session: string }) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(
    path: string,
    who: { subject: string; email: string; session: string },
    input: unknown,
    orgSlug: string,
  ) {
    const response = await httpApp.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        'x-ludy-org': orgSlug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (parsed && 'json' in parsed ? parsed.json : parsed) as Record<string, unknown> | null,
    };
  }

  async function seedMailMessage(params: {
    orgId: string;
    stream?: 'system' | 'transactional' | 'marketing';
    source: string;
    templateKey: string;
    toAddress: string | null;
    subject: string;
    payload?: Record<string, unknown>;
    status: EmailMessageStatus;
    errorCode?: string | null;
    createdAt: Date;
    sentAt?: Date | null;
  }): Promise<string> {
    const id = randomUUID();
    const toHash = createHash('sha256')
      .update((params.toAddress ?? `purged-${id}@example.test`).toLowerCase())
      .digest('hex');
    const initialStatus =
      params.status === 'queued' || params.status === 'sending' || params.status === 'suppressed'
        ? params.status
        : params.status === 'failed'
          ? 'queued'
          : 'sending';
    await admin(
      `INSERT INTO ludy_kernel.mail_message
         (org_id, id, stream, source, template_key, template_version, to_address, to_hash,
          subject, payload, message_id_header, status, attempts, created_at, updated_at)
       VALUES
         ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9::jsonb, $10, $11, 0, $12, $12)`,
      [
        params.orgId,
        id,
        params.stream ?? 'transactional',
        params.source,
        params.templateKey,
        params.toAddress,
        toHash,
        params.subject,
        JSON.stringify(params.payload ?? {}),
        `<${id}@ludy-test.example>`,
        initialStatus,
        params.createdAt,
      ],
    );

    if (params.status === 'failed') {
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'failed', attempts = 1, error_code = $3, updated_at = $4
          WHERE org_id = $1 AND id = $2`,
        [params.orgId, id, params.errorCode ?? 'SMTP_TIMEOUT', params.createdAt],
      );
    } else if (params.status === 'ambiguous') {
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'ambiguous', attempts = 1, updated_at = $3
          WHERE org_id = $1 AND id = $2`,
        [params.orgId, id, params.createdAt],
      );
    } else if (
      params.status === 'sent' ||
      params.status === 'delivered' ||
      params.status === 'bounced' ||
      params.status === 'complained'
    ) {
      const sentAt = params.sentAt ?? params.createdAt;
      await admin(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent', attempts = 1, sent_at = $3, provider = 'smtp', provider_message_id = $4, updated_at = $3
          WHERE org_id = $1 AND id = $2`,
        [params.orgId, id, sentAt, `prov-${id}`],
      );
      if (params.status !== 'sent') {
        await admin(
          `UPDATE ludy_kernel.mail_message
              SET status = $3, error_code = $4, updated_at = $5
            WHERE org_id = $1 AND id = $2`,
          [params.orgId, id, params.status, params.errorCode ?? null, sentAt],
        );
      }
    }
    return id;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries],
    };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);

    const cfg = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      PUBLIC_AUTH_URL: 'http://127.0.0.1:54321/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
    });

    httpApp = createHttpApp({
      config: cfg,
      runtime: api,
      store,
      authenticate: createAuthenticator(cfg, db),
      pool,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false },
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces RBAC, UTC usage/cap, 30-day strict source+org isolation, filtering, pagination, and server-side email masking', async () => {
    const ownerA = await seedUser('api-owner-a');
    const adminA = await seedUser('api-admin-a');
    const memberA = await seedUser('api-member-a');
    const viewerA = await seedUser('api-viewer-a');
    const ownerB = await seedUser('api-owner-b');

    const orgA = await createOrg(api, asUser(ownerA.userId), 'Công ty Email API A', randomUUID());
    const orgB = await createOrg(api, asUser(ownerB.userId), 'Công ty Email API B', randomUUID());

    await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgA.orgId, adminA.userId, 'admin']);
    await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgA.orgId, memberA.userId, 'member']);
    await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgA.orgId, viewerA.userId, 'viewer']);

    // Seed UTC daily usage: org A today = 42, org A yesterday = 99 (ignored), org B today = 77 (isolated).
    await admin(
      `INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count)
       VALUES
         ($1, (pg_catalog.now() AT TIME ZONE 'UTC')::date, 42),
         ($1, ((pg_catalog.now() AT TIME ZONE 'UTC')::date - 1), 99),
         ($2, (pg_catalog.now() AT TIME ZONE 'UTC')::date, 77)`,
      [orgA.orgId, orgB.orgId],
    );

    const nowMs = Date.now();
    const minutesAgo = (mins: number) => new Date(nowMs - mins * 60_000);
    const daysAgo = (days: number) => new Date(nowMs - days * 86_400_000);

    // 7 in-window org A source='email.api_v1' rows across distinct statuses (newest first by createdAt).
    const idDelivered = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.order_receipt',
      toAddress: 'alice.secret@example.test',
      subject: 'SECRET-SUBJECT-CANARY-DELIVERED',
      payload: { secret: 'SECRET-PAYLOAD-CANARY-1' },
      status: 'delivered',
      createdAt: minutesAgo(10),
      sentAt: minutesAgo(9),
    });
    const idBounced = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.invoice_notice',
      toAddress: 'bob@example.test',
      subject: 'SECRET-SUBJECT-CANARY-BOUNCED',
      payload: { secret: 'SECRET-PAYLOAD-CANARY-2' },
      status: 'bounced',
      errorCode: '550_USER_UNKNOWN',
      createdAt: minutesAgo(20),
      sentAt: minutesAgo(19),
    });
    const idFailedPurged = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.api_v1',
      toAddress: null,
      subject: 'SECRET-SUBJECT-CANARY-FAILED',
      payload: { secret: 'SECRET-PAYLOAD-CANARY-3' },
      status: 'failed',
      errorCode: 'SMTP_TIMEOUT',
      createdAt: minutesAgo(30),
    });
    const idQueued = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.welcome_api',
      toAddress: 'a@example.test',
      subject: 'Queued API mail',
      status: 'queued',
      createdAt: minutesAgo(40),
    });
    const idSending = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.otp_api',
      toAddress: 'xy@example.test',
      subject: 'Sending API mail',
      status: 'sending',
      createdAt: minutesAgo(50),
    });
    await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.alert_api',
      toAddress: 'carol@example.test',
      subject: 'Complained API mail',
      status: 'complained',
      createdAt: minutesAgo(60),
    });
    await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.alert_api',
      toAddress: 'dave@example.test',
      subject: 'Suppressed API mail',
      status: 'suppressed',
      createdAt: minutesAgo(70),
    });

    // Out-of-window (> 30 days) org A API row: MUST be excluded from both counts and table.
    const idOldApi = await seedMailMessage({
      orgId: orgA.orgId,
      source: 'email.api_v1',
      templateKey: 'email.old_api_template',
      toAddress: 'old@example.test',
      subject: 'OLD-API-CANARY',
      status: 'delivered',
      createdAt: daysAgo(35),
      sentAt: daysAgo(35),
    });

    // Same-org non-API rows: MUST NEVER appear in counts or table.
    const nonApiSources = [
      { source: 'hr.payslip.send', templateKey: 'hr.payslip', addr: 'employee-canary@example.test', stream: 'transactional' as const },
      { source: 'sign.otp', templateKey: 'sign.otp', addr: 'signer-canary@example.test', stream: 'transactional' as const },
      { source: 'finance.invoice.send', templateKey: 'finance.invoice', addr: 'finance-canary@example.test', stream: 'transactional' as const },
      { source: 'email.campaign', templateKey: 'email.campaign', addr: 'campaign-canary@example.test', stream: 'marketing' as const },
      { source: 'auth.magic_link', templateKey: 'auth.magic_link', addr: 'auth-canary@example.test', stream: 'system' as const },
      { source: 'email.api_v1.doi', templateKey: 'email.double_opt_in', addr: 'doi-canary@example.test', stream: 'transactional' as const },
    ];
    for (const item of nonApiSources) {
      await seedMailMessage({
        orgId: orgA.orgId,
        stream: item.stream,
        source: item.source,
        templateKey: item.templateKey,
        toAddress: item.addr,
        subject: `INTERNAL-${item.source}`,
        status: 'delivered',
        createdAt: minutesAgo(5),
        sentAt: minutesAgo(5),
      });
    }

    // Cross-org (org B) API row: MUST NEVER appear in org A's counts or table.
    const idOrgBApi = await seedMailMessage({
      orgId: orgB.orgId,
      source: 'email.api_v1',
      templateKey: 'email.org_b_canary_tpl',
      toAddress: 'orgb-canary@example.test',
      subject: 'ORG-B-CANARY',
      status: 'delivered',
      createdAt: minutesAgo(2),
      sentAt: minutesAgo(2),
    });

    // 1. RBAC: member and viewer receive FORBIDDEN via Runtime.query and HTTP RPC.
    for (const nonManager of [memberA, viewerA]) {
      await expect(
        api.query<EmailApiUsageOverviewResult>('email.api_usage.overview', {}, { actor: asUser(nonManager.userId), orgId: orgA.orgId }),
      ).rejects.toThrow(DomainError);

      const rpcDenied = await rpc('email/apiUsageOverview', nonManager, {}, orgA.slug);
      expect(rpcDenied.status).toBe(403);
    }

    // 2. Owner and admin succeed with exact UTC count, default cap (1000), 30-day counts, and masked recipients.
    const ownerOverview = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      {},
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(ownerOverview.utcDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ownerOverview.todaySentCount).toBe(42);
    expect(ownerOverview.dailySendCap).toBe(EMAIL_API_USAGE_DEFAULT_CAP);
    expect(ownerOverview.windowDays).toBe(EMAIL_API_USAGE_WINDOW_DAYS);
    expect(ownerOverview.counts).toEqual({
      total: 7,
      queued: 1,
      scheduled: 0,
      sending: 1,
      sent: 0,
      delivered: 1,
      bounced: 1,
      complained: 1,
      failed: 1,
      suppressed: 1,
      ambiguous: 0,
      cancelled: 0,
    });
    expect(ownerOverview.filteredTotal).toBe(7);
    expect(ownerOverview.messages).toHaveLength(7);

    // Every returned message item has ONLY the exact allowlisted keys.
    for (const item of ownerOverview.messages) {
      expect(Object.keys(item).sort()).toEqual(MESSAGE_ITEM_KEYS);
    }

    // Check ordering (newest first) and server-side email masking.
    expect(ownerOverview.messages[0]).toMatchObject({
      id: idDelivered,
      status: 'delivered',
      templateKey: 'email.order_receipt',
      recipientMasked: 'a***t@example.test',
      errorCode: null,
      attempts: 1,
    });
    expect(ownerOverview.messages[0]!.sentAt).not.toBeNull();
    expect(ownerOverview.messages[1]).toMatchObject({
      id: idBounced,
      status: 'bounced',
      templateKey: 'email.invoice_notice',
      recipientMasked: 'b***b@example.test',
      errorCode: '550_USER_UNKNOWN',
    });
    expect(ownerOverview.messages[2]).toMatchObject({
      id: idFailedPurged,
      status: 'failed',
      recipientMasked: null,
      errorCode: 'SMTP_TIMEOUT',
      sentAt: null,
    });
    expect(ownerOverview.messages[3]).toMatchObject({
      id: idQueued,
      status: 'queued',
      recipientMasked: 'a***@example.test',
    });
    expect(ownerOverview.messages[4]).toMatchObject({
      id: idSending,
      status: 'sending',
      recipientMasked: 'x***@example.test',
    });

    // Strict PII + cross-org + non-API + >30d canary absence check.
    const serialized = JSON.stringify(ownerOverview);
    for (const forbidden of [
      'alice.secret@example.test',
      'bob@example.test',
      'carol@example.test',
      'dave@example.test',
      'SECRET-SUBJECT-CANARY',
      'SECRET-PAYLOAD-CANARY',
      'email.old_api_template',
      'OLD-API-CANARY',
      idOldApi,
      'hr.payslip',
      'sign.otp',
      'finance.invoice',
      'email.campaign',
      'auth.magic_link',
      'email.double_opt_in',
      'employee-canary',
      'signer-canary',
      'finance-canary',
      'campaign-canary',
      'auth-canary',
      'doi-canary',
      'email.org_b_canary_tpl',
      'orgb-canary',
      idOrgBApi,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // 3. Admin HTTP RPC succeeds and reflects inline dailySendCap updates.
    const capUpdateRes = await rpc(
      'email/updateMarketingSetting',
      adminA,
      { apiDailySendCap: 2500, idempotencyKey: randomUUID() },
      orgA.slug,
    );
    expect(capUpdateRes.status).toBe(200);

    const adminRpc = await rpc('email/apiUsageOverview', adminA, {}, orgA.slug);
    expect(adminRpc.status).toBe(200);
    expect(adminRpc.body).toMatchObject({
      todaySentCount: 42,
      dailySendCap: 2500,
      windowDays: 30,
      filteredTotal: 7,
    });

    // 4. Status filtering keeps full 30-day counts while narrowing filteredTotal and messages.
    const bouncedOnly = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      { status: 'bounced', limit: 20, offset: 0 },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(bouncedOnly.counts.total).toBe(7);
    expect(bouncedOnly.counts.bounced).toBe(1);
    expect(bouncedOnly.filteredTotal).toBe(1);
    expect(bouncedOnly.messages).toHaveLength(1);
    expect(bouncedOnly.messages[0]!.id).toBe(idBounced);

    // 5. Pagination returns non-overlapping ordered slices.
    const page1 = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      { limit: 2, offset: 0 },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    const page2 = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      { limit: 2, offset: 2 },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(page1.filteredTotal).toBe(7);
    expect(page2.filteredTotal).toBe(7);
    expect(page1.messages.map((m) => m.id)).toEqual([idDelivered, idBounced]);
    expect(page2.messages.map((m) => m.id)).toEqual([idFailedPurged, idQueued]);

    // 6. Org B sees only its own UTC counter (77) and its own 1 API message.
    const orgBOverview = await api.query<EmailApiUsageOverviewResult>(
      'email.api_usage.overview',
      {},
      { actor: asUser(ownerB.userId), orgId: orgB.orgId },
    );
    expect(orgBOverview.todaySentCount).toBe(77);
    expect(orgBOverview.dailySendCap).toBe(EMAIL_API_USAGE_DEFAULT_CAP);
    expect(orgBOverview.counts.total).toBe(1);
    expect(orgBOverview.messages).toHaveLength(1);
    expect(orgBOverview.messages[0]!.id).toBe(idOrgBApi);
  });
});
