// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #543): security, isolation, role execute matrix, and zero-enumeration invariants
// for Email E6 one-click unsubscribe (/-/u/:token), mailto:unsubscribe+<token>, and token revocation.
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailContact, EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, defineCommand, generateVaultKey, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import type { MailProvider } from '@ludy/mail';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import {
  parseUnsubscribeKeyRing,
  signUnsubscribeMailtoToken,
  signUnsubscribeToken,
  unsubscribeTokenSha256,
} from '../../src/email-unsubscribe-tokens.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  auditRoleFunctionExecute,
  auditRoleTablePrivileges,
  createDbClient,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SUITE = ADMIN ? describe : describe.skip;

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

const enqueueMarketingMail = defineCommand({
  sideEffect: 'internal',
  name: 'email.inv_marketing.enqueue',
  input: z.object({
    to: z.string().email(),
    contactPointId: z.string().uuid().optional(),
    topicId: z.string().uuid().optional(),
    subject: z.string(),
  }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'] as const,
  handler: async (ctx, input) => {
    return createMailMessage(ctx, {
      stream: 'marketing',
      source: 'email.inv_marketing.enqueue',
      templateKey: 'email.test_marketing',
      to: input.to,
      subject: input.subject,
      status: 'queued',
      payload:
        input.contactPointId && input.topicId
          ? { contactPointId: input.contactPointId, topicId: input.topicId }
          : {},
    });
  },
});

const enqueueTransactionalMail = defineCommand({
  sideEffect: 'internal',
  name: 'email.inv_transactional.enqueue',
  input: z.object({
    to: z.string().email(),
    subject: z.string(),
  }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'] as const,
  handler: async (ctx, input) => {
    return createMailMessage(ctx, {
      stream: 'transactional',
      source: 'email.inv_transactional.enqueue',
      templateKey: 'email.test_tx',
      to: input.to,
      subject: input.subject,
      status: 'queued',
      payload: {},
    });
  },
});

SUITE('email unsubscribe security invariants (#543)', () => {
  const dbName = `ludy_inv_e6_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let ids: DbIdentifiers;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let webDistDir = '';
  const currentKey = randomBytes(32).toString('base64');
  const previousKey = randomBytes(32).toString('hex');

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID(), mfaAt: null });

  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function seedOwner(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Org ${label}`, randomUUID());
    return { userId, orgId: org.orgId };
  }

  function buildApp(opts: { entitled?: boolean } = {}) {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-e6-invariant',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'jwt',
      PUBLIC_URL: 'https://api.ludy-test.example',
      PUBLIC_AUTH_URL: 'https://auth.ludy-test.example/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: currentKey,
      EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: previousKey,
      WEB_DIST: webDistDir,
    });
    const rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      entitlements: async () => (opts.entitled === false ? [] : ['full']),
    }).register({
      commands: [...kernelCommands, ...emailCommands, enqueueMarketingMail, enqueueTransactionalMail],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    });
    const ring = parseUnsubscribeKeyRing(cfg);
    const fakeMailer: MailProvider = {
      name: 'smtp',
      enabled: false,
      sendRetrySafety: 'never',
      async send() {
        return { status: 'accepted' };
      },
    };
    const app = createHttpApp({
      config: cfg,
      runtime: rt,
      store: new MemoryStore(),
      authenticate: createAuthenticator(cfg, createDb(pool)),
      pool,
      aiEnabled: false,
      mailer: fakeMailer,
      broker: new CredentialVault([parseVaultKey(generateVaultKey())]),
      unsubscribeKeyRing: ring,
    });
    return { app, ring };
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
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.role('app');
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.role('worker');
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const registered = {
      commands: [...kernelCommands, ...emailCommands, enqueueMarketingMail, enqueueTransactionalMail],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);

    webDistDir = mkdtempSync(join(tmpdir(), 'ludy-inv-e6-web-'));
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Ludy</title>');
  });

  afterAll(async () => {
    if (webDistDir) rmSync(webDistDir, { recursive: true, force: true });
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('locks down unsubscribe_revocation RLS/privileges and pins SECURITY DEFINER search_path & EXECUTE matrix', async () => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const rlsRows = await client.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relrowsecurity, c.relforcerowsecurity
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = 'unsubscribe_revocation'`,
        [ids.schema('email')],
      );
      expect(rlsRows.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false });

      const tablePrivs = await auditRoleTablePrivileges(
        client,
        ids,
        'ludy_email.unsubscribe_revocation',
        ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        'non_system',
      );
      expect(tablePrivs.filter((r) => r.ok)).toEqual([]);

      const matrix: Array<[string, readonly string[], readonly string[]]> = [
        [`${ids.schema('email')}.unsubscribe_view(uuid,uuid,uuid,uuid,text)`, ['ludy_app'], ['ludy_app']],
        [`${ids.schema('email')}.unsubscribe_apply(uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])`, ['ludy_app'], ['ludy_app']],
        // ludy_app, ludy_worker, ludy_definer_tenant, and ludy_definer_einvoice inherit ludy_tenant, so check exact direct ACL grant (['ludy_tenant']) plus effective privileges and context guard.
        [`${ids.schema('email')}.unsubscribe_token_revoke(text,uuid,uuid,text)`, ['ludy_tenant'], ['ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant', 'ludy_definer_einvoice']],
        [`${ids.schema('email')}.personal_data_erase_unsubscribe_revocations(uuid[])`, ['ludy_tenant'], ['ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant', 'ludy_definer_einvoice']],
        [`${ids.schema('email')}.unsubscribe_token_resolve_mail(uuid,text)`, ['ludy_worker'], ['ludy_worker']],
      ];
      for (const [fn, expectedDirect, expectedEffective] of matrix) {
        const meta = await client.query<{ prosecdef: boolean; proconfig: string[] | null; acl: string | null }>(
          `SELECT prosecdef, proconfig, pg_catalog.array_to_string(proacl, ',') AS acl
             FROM pg_catalog.pg_proc
            WHERE oid = $1::regprocedure`,
          [fn],
        );
        expect(meta.rows[0]?.prosecdef, `${fn} must be SECURITY DEFINER`).toBe(true);
        expect(meta.rows[0]?.proconfig, `${fn} must pin search_path`).toContain('search_path=pg_catalog, pg_temp');
        expect(meta.rows[0]?.acl ?? '', `${fn} must not grant EXECUTE to PUBLIC`).not.toMatch(/(^|[{,])=X\//);

        const directGrants = await client.query<{ rolname: string }>(
          `SELECT a.rolname
             FROM pg_catalog.pg_proc p,
                  pg_catalog.aclexplode(COALESCE(p.proacl, ARRAY[]::aclitem[])) ac
             JOIN pg_catalog.pg_roles a ON a.oid = ac.grantee
            WHERE p.oid = $1::regprocedure AND ac.privilege_type = 'EXECUTE' AND NOT a.rolsuper
            ORDER BY a.rolname`,
          [fn],
        );
        expect(directGrants.rows.map((r) => r.rolname), `${fn} direct ACL mismatch`).toEqual([...expectedDirect].sort());

        const { rows } = await auditRoleFunctionExecute(client, ids, fn, expectedEffective, 'non_system');
        const bad = rows.filter((r) => r.ok !== r.expected);
        let diag = '';
        if (bad.length > 0) {
          // DIAGNOSTIC (#6430, throwaway branch, never merged): how the flagged role gets EXECUTE.
          const members = await client.query(
            `SELECT m.roleid::regrole::text AS role, m.member::regrole::text AS member, m.grantor::regrole::text AS grantor, m.admin_option, m.inherit_option, m.set_option
               FROM pg_catalog.pg_auth_members m
              WHERE m.member = ANY($1::regrole[]) OR m.roleid = ANY($1::regrole[]) OR m.grantor = ANY($1::regrole[])`,
            [bad.map((r) => `"${r.rolname}"`)],
          );
          const owner = await client.query(`SELECT proowner::regrole::text AS owner, proacl::text AS acl FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure`, [fn]);
          const flags = await client.query(`SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])`, [bad.map((r) => r.rolname)]);
          const dbs = await client.query(`SELECT datname, datdba::regrole::text AS owner FROM pg_catalog.pg_database WHERE datdba = ANY($1::regrole[])`, [bad.map((r) => `"${r.rolname}"`)]);
          diag = ` DIAG ${JSON.stringify({ bad, members: members.rows, owner: owner.rows, flags: flags.rows, dbs: dbs.rows })}`;
        }
        expect(bad, `${fn} execute matrix mismatch${diag}`).toEqual([]);
      }
    } finally {
      await client.end();
    }

    // Calling tenant-only context definers directly as ludy_app without a sealed user context must fail closed (FORBIDDEN / 42501).
    await expect(
      pool.query(`SELECT ludy_email.unsubscribe_token_revoke($1::text, NULL, NULL, 'direct')`, ['a'.repeat(64)]),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(
      pool.query(`SELECT ludy_email.personal_data_erase_unsubscribe_revocations($1::uuid[])`, [[randomUUID()]]),
    ).rejects.toThrow(/FORBIDDEN/);
  });

  it('returns the exact same generic page for forged, tampered, expired, revoked, wrong-mail, off-app, and unentitled tokens without mutating DB', async () => {
    const owner = await seedOwner('E6-Sec');
    const otherOwner = await seedOwner('E6-Other');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Tin tức', preferenceText: 'Tin tức sản phẩm', isDefault: true },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'sec@example.com', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const otherContact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'other-sec@example.com', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const mail = await api.execute<{ id: string }>(
      'email.inv_marketing.enqueue',
      { to: 'sec@example.com', contactPointId: contact.id, topicId: topic.id, subject: 'Tin' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const txMail = await api.execute<{ id: string }>(
      'email.inv_transactional.enqueue',
      { to: 'sec@example.com', subject: 'Biên lai' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const otherPersonMail = await api.execute<{ id: string }>(
      'email.inv_marketing.enqueue',
      { to: 'other-sec@example.com', contactPointId: otherContact.id, topicId: topic.id, subject: 'Khác' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const payloadlessMarketingMail = await api.execute<{ id: string }>(
      'email.inv_marketing.enqueue',
      { to: 'sec@example.com', subject: 'Khong payload' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );

    const { app, ring } = buildApp();
    const validToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: mail.id },
      ring,
    )!;
    const tamperedToken = `${validToken.slice(0, -1)}${validToken.endsWith('A') ? 'B' : 'A'}`;
    const expiredToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: mail.id },
      ring,
      Date.now() - 401 * 86_400_000,
      1,
    )!;
    const wrongPersonToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: otherPersonMail.id },
      ring,
    )!;
    const txStreamToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: txMail.id },
      ring,
    )!;
    const payloadlessToken = signUnsubscribeToken(
      { orgId: owner.orgId, contactPointId: contact.id, topicId: topic.id, mailId: payloadlessMarketingMail.id },
      ring,
    )!;

    const baselineRes = await app.request('http://api.ludy-test.example/-/u/completely-forged-token');
    expect(baselineRes.status).toBe(200);
    const baselineBody = await baselineRes.text();

    for (const candidate of [tamperedToken, expiredToken, wrongPersonToken, txStreamToken, payloadlessToken]) {
      const g = await app.request(`http://api.ludy-test.example/-/u/${candidate}`);
      expect(g.status).toBe(200);
      expect(await g.text()).toBe(baselineBody);
      const p = await app.request(`http://api.ludy-test.example/-/u/${candidate}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      });
      expect(p.status).toBe(200);
      expect(await p.text()).toBe(baselineBody);
    }

    // Off-app / unentitled org gets exact same generic page without mutation.
    await admin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['email'], apps_version = apps_version + 1 WHERE org_id = $1`, [owner.orgId]);
    const offAppRes = await app.request(`http://api.ludy-test.example/-/u/${validToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(offAppRes.status).toBe(200);
    expect(await offAppRes.text()).toBe(baselineBody);
    await admin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`, [owner.orgId]);

    const { app: unentitledApp } = buildApp({ entitled: false });
    const unentitledRes = await unentitledApp.request(`http://api.ludy-test.example/-/u/${validToken}`);
    expect(unentitledRes.status).toBe(200);
    expect(await unentitledRes.text()).toBe(baselineBody);

    // Cross-org revocation fails cleanly with CONTACT_POINT_NOT_FOUND / MAIL_NOT_FOUND.
    await expect(
      api.execute(
        'email.unsubscribe_token.revoke',
        { tokenSha256: unsubscribeTokenSha256(validToken), contactPointId: contact.id, reason: 'cross-org' },
        { actor: asUser(otherOwner.userId), orgId: otherOwner.orgId },
      ),
    ).rejects.toThrow();
    await expect(
      api.execute(
        'email.unsubscribe_token.revoke',
        { tokenSha256: unsubscribeTokenSha256(validToken), mailId: mail.id, reason: 'cross-org-mail' },
        { actor: asUser(otherOwner.userId), orgId: otherOwner.orgId },
      ),
    ).rejects.toThrow();

    // Member (non-manager) cannot revoke unsubscribe tokens.
    const memberTag = `member-${randomUUID().slice(0, 8)}`;
    const memberId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: memberTag, email: `${memberTag}@example.com`, name: null });
    await admin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [owner.orgId, memberId]);
    await expect(
      api.execute(
        'email.unsubscribe_token.revoke',
        { tokenSha256: unsubscribeTokenSha256(validToken), contactPointId: contact.id, mailId: mail.id, reason: 'unauth' },
        { actor: asUser(memberId), orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    // Admin revoke succeeds and blocks subsequent GET/POST and mailto resolution with identical generic page.
    await api.execute(
      'email.unsubscribe_token.revoke',
      { tokenSha256: unsubscribeTokenSha256(validToken), contactPointId: contact.id, mailId: mail.id, reason: 'leaked' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const revokedGet = await app.request(`http://api.ludy-test.example/-/u/${validToken}`);
    expect(revokedGet.status).toBe(200);
    expect(await revokedGet.text()).toBe(baselineBody);
    const revokedPost = await app.request(`http://api.ludy-test.example/-/u/${validToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(revokedPost.status).toBe(200);
    expect(await revokedPost.text()).toBe(baselineBody);

    const mailtoTok = signUnsubscribeMailtoToken(mail.id, ring)!;
    const workerClient = createDbClient(
      (() => {
        const u = new URL(adminUrl);
        u.username = ids.role('worker');
        u.password = 'test-worker-pw';
        return u.toString();
      })(),
      ids,
    );
    await workerClient.connect();
    try {
      const resolvedAfterRevoke = await workerClient.query(
        `SELECT * FROM ludy_email.unsubscribe_token_resolve_mail($1::uuid, $2::text)`,
        [mail.id, unsubscribeTokenSha256(mailtoTok)],
      );
      expect(resolvedAfterRevoke.rows).toHaveLength(0);
    } finally {
      await workerClient.end();
    }

    // email.subscription.opt_out rejects wrong-contact / transactional mailId cleanly.
    await expect(
      worker.execute(
        'email.subscription.opt_out',
        { contactPointId: contact.id, topicId: topic.id, mailId: otherPersonMail.id, source: 'unsubscribe:mailto' },
        { actor: { type: 'system', component: 'test' }, orgId: owner.orgId },
      ),
    ).rejects.toThrow();
    await expect(
      worker.execute(
        'email.subscription.opt_out',
        { contactPointId: contact.id, topicId: topic.id, mailId: txMail.id, source: 'unsubscribe:mailto' },
        { actor: { type: 'system', component: 'test' }, orgId: owner.orgId },
      ),
    ).rejects.toThrow();
    await expect(
      worker.execute(
        'email.subscription.opt_out',
        { contactPointId: contact.id, topicId: topic.id, mailId: payloadlessMarketingMail.id, source: 'unsubscribe:mailto' },
        { actor: { type: 'system', component: 'test' }, orgId: owner.orgId },
      ),
    ).rejects.toThrow();

    // Mismatched contactPointId/to_address or disabled Email app suppresses marketing mail at send decision with distinct error_code & suppression_code.
    const mismatchMail = await api.execute<{ id: string }>(
      'email.inv_marketing.enqueue',
      { to: 'other-sec@example.com', contactPointId: contact.id, topicId: topic.id, subject: 'Sai nguoi nhan' },
      { actor: asUser(owner.userId), orgId: owner.orgId },
    );
    const mismatchBegin = await worker.execute<{ action: string }>(
      'kernel.mail.queue.begin',
      { messageId: mismatchMail.id, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'test' }, orgId: owner.orgId },
    );
    expect(mismatchBegin.action).toBe('suppressed');
    const mismatchRow = await admin<{ error_code: string | null }>(
      `SELECT error_code FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [owner.orgId, mismatchMail.id],
    );
    expect(mismatchRow[0]?.error_code).toBe('UNSUBSCRIBED_TOPIC');
    const mismatchAudit = await admin<{ suppression_code: string | null }>(
      `SELECT detail->>'suppression_code' AS suppression_code FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mail.queue.begin' AND detail->>'message_id' = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [owner.orgId, mismatchMail.id],
    );
    expect(mismatchAudit[0]?.suppression_code).toBe('topic_unsubscribed');

    await admin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['email'], apps_version = apps_version + 1 WHERE org_id = $1`, [owner.orgId]);
    const offAppBegin = await worker.execute<{ action: string }>(
      'kernel.mail.queue.begin',
      { messageId: mail.id, provider: 'smtp', safety: 'never' },
      { actor: { type: 'system', component: 'test' }, orgId: owner.orgId },
    );
    expect(offAppBegin.action).toBe('suppressed');
    const offAppRow = await admin<{ error_code: string | null }>(
      `SELECT error_code FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [owner.orgId, mail.id],
    );
    expect(offAppRow[0]?.error_code).toBe('MODULE_OFF');
    const offAppAudit = await admin<{ suppression_code: string | null }>(
      `SELECT detail->>'suppression_code' AS suppression_code FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mail.queue.begin' AND detail->>'message_id' = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [owner.orgId, mail.id],
    );
    expect(offAppAudit[0]?.suppression_code).toBe('email_app_disabled');
    await admin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[], apps_version = apps_version + 1 WHERE org_id = $1`, [owner.orgId]);

    // Subscription remained 'subscribed' across every rejected/invalid/revoked attempt.
    const subRows = await admin<{ status: string }>(
      `SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
      [owner.orgId, contact.id, topic.id],
    );
    expect(subRows[0]?.status).toBe('subscribed');
  });
});
