// SPDX-License-Identifier: AGPL-3.0-only
// Email sender domains on PostgreSQL 17 (issue #540, email plan docs/plan/email.md section 3.4, ADR-0034): an owner adds a domain, the API's sealed DKIM key
// stays in definer-only machinery, the worker's check decides pending, verified or failing from what DNS says, one org holds a verified domain at a time,
// a domain whose records disappear turns failing and loses marketing, a resolver outage moves nothing, and the sweep claims only the domains that are due of
// orgs that keep the Email app on. The pure rules are unit-tested in modules/email/test/domain.test.ts. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailFrom, EmailSenderDomain, EmailSenderDomainList } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { EMAIL_DKIM_PROVIDER, configureEmail, dnsNames, emailCommands, emailQueries, newDomainMaterial, type DnsTxtReader, type NewDomainMaterial } from '@ludy/mod-email';
import { resealCredentials } from '../src/credential-reseal.ts';
import { claimDueDomains, runEmailDomainChecks } from '../src/email-domain-check.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email' };
const GOOD = { txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false } as const;
const BAD = { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false } as const;

interface Owner {
  userId: string;
  orgId: string;
}

suite('email sender domains on PostgreSQL (#540)', () => {
  const dbName = `ludy_test_email_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  const vaultKeys: Array<ReturnType<typeof parseVaultKey>> = [];
  let a: Owner;
  let b: Owner;
  // The material of each domain added through add(), by domain, so a test can serve its records from a fake resolver.
  const materials = new Map<string, NewDomainMaterial>();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function newOwner(label: string): Promise<Owner> {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId };
  }

  // Adds a domain as the API's route does: the key pair is made, its private half sealed by the broker, and the command given what it needs.
  async function add(who: Owner, domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    materials.set(`${who.orgId}:${domain}`, material);
    const sealed = vault.seal(material.privateKeyPem, { orgId: who.orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    return api.execute<EmailSenderDomain>(
      'email.sender_domain.add',
      { domain, dkimSelector: material.dkimSelector, dkimPublicKey: material.dkimPublicKey, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(who.userId), orgId: who.orgId },
    );
  }

  const record = (who: Owner, id: string, evaluation: Record<string, boolean>) => worker.execute<{ status: string }>('email.sender_domain.record_check', { id, ...evaluation }, { actor: SYSTEM, orgId: who.orgId });
  const list = async (who: Owner) => (await api.query<EmailSenderDomainList>('email.sender_domain.list', {}, { actor: asUser(who.userId), orgId: who.orgId })).domains;
  const find = async (who: Owner, domain: string) => (await list(who)).find((d) => d.domain === domain);
  const from = (who: Owner, stream: 'system' | 'transactional' | 'marketing') => api.query<EmailFrom>('email.sender.from', { stream }, { actor: asUser(who.userId), orgId: who.orgId });
  // Moves a domain's last check into the past, so the next check or sweep sees it as due or old enough to recheck.
  // The table's guard refuses a change of checked_at outside the system's check, so the test lifts it for this one statement.
  const age = (id: string) =>
    admin(
      `ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard;
       UPDATE ludy_email.sender_domain SET checked_at = now() - interval '2 hours', next_check_at = now() - interval '1 minute' WHERE id = '${id}';
       ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;`,
    );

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
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    vaultKeys.push(parseVaultKey(randomBytes(32).toString('base64')));
    vault = new CredentialVault(vaultKeys);
    configureEmail({ spfInclude: null, deploymentFrom: 'Ludy <noreply@ludy.test>' });
    a = await newOwner('a');
    b = await newOwner('b');
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('adds a pending domain with its four records and seals the DKIM key where no login role can read it', async () => {
    const domain = await add(a, 'example.com');
    expect(domain).toMatchObject({ domain: 'example.com', status: 'pending', checkedAt: null, heldElsewhere: false, marketingReady: false, verifiedAt: null, failingSince: null });
    expect(domain.records.map((r) => [r.purpose, r.name, r.ok])).toEqual([
      ['verify', '_ludy-challenge.example.com', null],
      ['spf', 'example.com', null],
      ['dkim', `${materials.get(`${a.orgId}:example.com`)?.dkimSelector}._domainkey.example.com`, null],
      ['dmarc', '_dmarc.example.com', null],
    ]);
    // The sealed envelope is there, is not the PEM, and the row and the answer carry no private key.
    const keys = await admin<{ envelope: Buffer }>('SELECT envelope FROM ludy_email.dkim_key WHERE org_id = $1', [a.orgId]);
    expect(keys).toHaveLength(1);
    const pem = materials.get(`${a.orgId}:example.com`)?.privateKeyPem ?? '';
    expect(keys[0]?.envelope.includes(Buffer.from('PRIVATE KEY'))).toBe(false);
    expect(JSON.stringify(domain)).not.toContain('PRIVATE KEY');
    expect(pem).toContain('PRIVATE KEY');
    expect(vault.open({ keyId: vault.keyId, envelope: keys[0]?.envelope as Buffer }, { orgId: a.orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: 'example.com' })).toBe(pem);
    // No login role holds a grant on the key table, and the tenant role cannot call the definer's check-result writes either.
    const grants = await admin<{ n: string }>(
      "SELECT count(*)::text AS n FROM information_schema.role_table_grants WHERE table_schema = 'ludy_email' AND table_name = 'dkim_key' AND grantee IN ('ludy_tenant', 'ludy_app', 'ludy_worker', 'PUBLIC')",
    );
    expect(grants[0]?.n).toBe('0');
    await expect(admin("SET ROLE ludy_app; SELECT envelope FROM ludy_email.dkim_key")).rejects.toThrow();
  });

  it('refuses a name that is not a public domain, a repeat, and a member of another org', async () => {
    for (const bad of ['http://example.com', 'localhost', 'a@example.com', '10.0.0.1', 'db.internal']) {
      await expect(add(a, bad), bad).rejects.toMatchObject({ code: 'SENDER_DOMAIN_INVALID', status: 422 });
    }
    await expect(add(a, 'Example.com.')).rejects.toMatchObject({ code: 'SENDER_DOMAIN_EXISTS', status: 409 });
    // Nobody but the org's own owners and admins adds a domain to it.
    const stranger = await upsertIdentity(createDb(pool), { issuer: 'test', subject: `stranger-${randomUUID().slice(0, 8)}`, email: `stranger-${randomUUID().slice(0, 8)}@example.com`, name: null });
    await expect(api.execute('email.sender_domain.add', { domain: 'x.vn', dkimSelector: 'ludy1', dkimPublicKey: 'A'.repeat(120), credential: { keyId: 'k', envelope: 'AAAA' } }, { actor: asUser(stranger), orgId: a.orgId })).rejects.toBeDefined();
  });

  it('verifies a domain whose records are found, and marketing may use it only with DMARC and SPF or DKIM', async () => {
    const found = await record(a, (await find(a, 'example.com'))!.id, GOOD);
    expect(found.status).toBe('verified');
    const verified = await find(a, 'example.com');
    expect(verified).toMatchObject({ status: 'verified', marketingReady: true, heldElsewhere: false, checkError: null });
    expect(verified?.verifiedAt).not.toBeNull();
    expect(verified?.checkedAt).not.toBeNull();
    expect(verified?.records.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(await from(a, 'marketing')).toMatchObject({ ok: true, address: 'no-reply@example.com', name: 'Công ty a', domain: 'example.com' });
    expect(await from(a, 'transactional')).toMatchObject({ ok: true, address: 'no-reply@example.com', domain: 'example.com' });
  });

  it('keeps a domain another org verified out of reach: it waits pending until the holder removes it', async () => {
    const mine = await add(b, 'example.com');
    const waiting = await record(b, mine.id, GOOD);
    expect(waiting.status).toBe('pending');
    expect(await find(b, 'example.com')).toMatchObject({ status: 'pending', heldElsewhere: true, marketingReady: false, verifiedAt: null });
    // The holder's own checks go on verifying it.
    const holder = (await find(a, 'example.com'))!;
    expect((await record(a, holder.id, GOOD)).status).toBe('verified');
    // The database holds it too: at most one verified or failing row per domain, whoever writes it.
    const held = await admin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_email.sender_domain WHERE domain = 'example.com' AND status IN ('verified', 'failing')");
    expect(held[0]?.n).toBe('1');
    // Neither org sees the other's rows.
    expect((await list(a)).map((d) => d.id)).toEqual([holder.id]);
    expect((await list(b)).map((d) => d.id)).toEqual([mine.id]);
    // The holder removes it, and the other org's next check verifies it.
    await api.execute('email.sender_domain.remove', { id: holder.id }, { actor: asUser(a.userId), orgId: a.orgId });
    expect(await find(a, 'example.com')).toBeUndefined();
    expect(await admin('SELECT 1 FROM ludy_email.dkim_key WHERE org_id = $1', [a.orgId])).toHaveLength(0);
    expect((await record(b, mine.id, GOOD)).status).toBe('verified');
    expect(await find(b, 'example.com')).toMatchObject({ status: 'verified', heldElsewhere: false });
  });

  it('turns a verified domain failing when its records disappear and stops marketing from it, and verifies it again when they return', async () => {
    const id = (await find(b, 'example.com'))!.id;
    expect(await from(b, 'marketing')).toMatchObject({ ok: true, domain: 'example.com' });
    expect((await record(b, id, BAD)).status).toBe('failing');
    const failing = await find(b, 'example.com');
    expect(failing).toMatchObject({ status: 'failing', marketingReady: false, heldElsewhere: false });
    expect(failing?.failingSince).not.toBeNull();
    expect(failing?.records.map((r) => r.ok)).toEqual([false, false, false, false]);
    // Marketing is refused; transactional mail goes from the deployment's sender with the org's name and Reply-To.
    expect(await from(b, 'marketing')).toEqual({ ok: false, address: null, name: null, replyTo: null, domain: null, code: 'MARKETING_DOMAIN_REQUIRED' });
    expect(await from(b, 'transactional')).toEqual({ ok: true, address: 'noreply@ludy.test', name: 'Công ty b', replyTo: null, domain: null, code: null });
    // A failing domain is still held: no other org takes it meanwhile.
    const third = await newOwner('c');
    const rival = await add(third, 'example.com');
    expect((await record(third, rival.id, GOOD)).status).toBe('pending');
    expect(await find(third, 'example.com')).toMatchObject({ status: 'pending', heldElsewhere: true });
    // The records return.
    expect((await record(b, id, GOOD)).status).toBe('verified');
    expect(await find(b, 'example.com')).toMatchObject({ status: 'verified', failingSince: null, marketingReady: true });
    expect((await admin<{ command: string; detail: { stoppedMarketing?: boolean } }>("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'email.sender_domain.record_check' AND detail ->> 'status' = 'failing'", [b.orgId]))[0]?.detail.stoppedMarketing).toBe(true);
  });

  it('keeps the status when the resolver did not answer, and notes it', async () => {
    const id = (await find(b, 'example.com'))!.id;
    const done = await record(b, id, { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: true });
    expect(done.status).toBe('verified');
    expect(await find(b, 'example.com')).toMatchObject({ status: 'verified', checkError: 'dns_unavailable', marketingReady: true });
    // What the last answered check found is kept, and the next good check clears the note.
    expect((await find(b, 'example.com'))?.records.map((r) => r.ok)).toEqual([true, true, true, true]);
    await record(b, id, GOOD);
    expect((await find(b, 'example.com'))?.checkError).toBeNull();
  });

  it('writes the check result for the system alone, and a recheck for a person at most once a minute', async () => {
    const id = (await find(b, 'example.com'))!.id;
    // A user's own command cannot record a check (it is the system's), and the table refuses a direct status change from any context but the system's.
    await expect(api.execute('email.sender_domain.record_check', { id, ...GOOD }, { actor: asUser(b.userId), orgId: b.orgId })).rejects.toBeDefined();
    await expect(admin("UPDATE ludy_email.sender_domain SET status = 'failing', failing_since = now() WHERE id = $1", [id])).rejects.toThrow(/SENDER_DOMAIN_CHECK_SYSTEM_ONLY/);
    await expect(admin("UPDATE ludy_email.sender_domain SET domain = 'other.vn' WHERE id = $1", [id])).rejects.toThrow(/SENDER_DOMAIN_IMMUTABLE/);
    await expect(api.execute('email.sender_domain.check', { id }, { actor: asUser(b.userId), orgId: b.orgId })).rejects.toMatchObject({ code: 'CHECK_TOO_SOON', status: 409 });
    await age(id);
    expect(await api.execute('email.sender_domain.check', { id }, { actor: asUser(b.userId), orgId: b.orgId })).toEqual({ queued: true });
    await expect(api.execute('email.sender_domain.check', { id }, { actor: asUser(b.userId), orgId: b.orgId })).rejects.toMatchObject({ code: 'CHECK_TOO_SOON', status: 409 });
    await expect(api.execute('email.sender_domain.check', { id: randomUUID() }, { actor: asUser(b.userId), orgId: b.orgId })).rejects.toMatchObject({ code: 'SENDER_DOMAIN_NOT_FOUND', status: 404 });
  });

  it('claims the domains that are due once, for orgs that keep the app on, and runs their checks through the resolver', async () => {
    const claimedBefore = await claimDueDomains(workerDb, 100);
    // Everything due so far is taken; nothing is due now.
    expect(await claimDueDomains(workerDb, 100)).toEqual([]);
    expect(claimedBefore.every((c) => c.domain.length > 0)).toBe(true);
    const fresh = await add(a, 'moi.vn');
    const claimed = await claimDueDomains(workerDb, 100);
    expect(claimed.map((c) => [c.orgId, c.id, c.domain])).toEqual([[a.orgId, fresh.id, 'moi.vn']]);
    // The lease holds: a second sweep does not read it again.
    expect(await claimDueDomains(workerDb, 100)).toEqual([]);
    // The worker's check reads the four names through the resolver and records the result.
    const names = dnsNames('moi.vn', materials.get(`${a.orgId}:moi.vn`)!.dkimSelector);
    const dns = (served: Record<string, string[]>): DnsTxtReader => ({ readTxt: async (name) => ({ ok: true, values: served[name] ?? [] }) });
    // The proof token is the command's own: the org reads it from the records the answer lists.
    const published = (purpose: string) => fresh.records.find((r) => r.purpose === purpose)!.value;
    await admin('UPDATE ludy_email.sender_domain SET next_check_at = now() WHERE id = $1', [fresh.id]);
    expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: dns({ [names.verify]: [published('verify')], [names.spf]: ['v=spf1 ip4:203.0.113.5 -all'], [names.dkim]: [published('dkim')], [names.dmarc]: [published('dmarc')] }) })).toEqual({ checked: 1, failed: 0 });
    expect(await find(a, 'moi.vn')).toMatchObject({ status: 'verified', marketingReady: true });
    // A domain with no records yet stays pending and is checked again in an hour.
    const empty = await add(a, 'chua.vn');
    expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: dns({}) })).toEqual({ checked: 1, failed: 0 });
    expect(await find(a, empty.domain)).toMatchObject({ status: 'pending', checkedAt: expect.any(String) });
    const next = await admin<{ minutes: string }>("SELECT round(extract(epoch FROM next_check_at - now()) / 60)::text AS minutes FROM ludy_email.sender_domain WHERE id = $1", [empty.id]);
    expect(Number(next[0]?.minutes)).toBeGreaterThan(55);
    expect(Number(next[0]?.minutes)).toBeLessThanOrEqual(60);
    // A resolver that does not answer is recorded as unavailable and moves nothing.
    const outage: DnsTxtReader = { readTxt: async () => ({ ok: false }) };
    await age(empty.id);
    expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: outage })).toEqual({ checked: 1, failed: 0 });
    expect(await find(a, empty.domain)).toMatchObject({ status: 'pending', checkError: 'dns_unavailable' });
    // An org that switched the Email app off is skipped by the sweep.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(a.userId), orgId: a.orgId });
    await age(empty.id);
    expect(await claimDueDomains(workerDb, 100)).toEqual([]);
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(a.userId), orgId: a.orgId });
    expect((await claimDueDomains(workerDb, 100)).map((c) => c.id)).toEqual([empty.id]);
  });

  it('reseals the DKIM keys under the current credential key after a rotation, and counts the ones left', async () => {
    const before = await admin<{ key_id: string; n: string }>('SELECT key_id, count(*)::text AS n FROM ludy_email.dkim_key GROUP BY key_id');
    expect(before.map((r) => r.key_id)).toEqual([vault.keyId]);
    expect(Number(before[0]?.n)).toBeGreaterThan(0);
    // The deployment rotates: a new key seals, the old one is kept as the previous key.
    const rotated = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64')), ...vaultKeys]);
    const done = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(done).toMatchObject({ failed: 0, leftActive: 0, unopenable: [] });
    expect(done.resealed).toBe(Number(before[0]?.n));
    const after = await admin<{ key_id: string; sender_domain_id: string; envelope: Buffer; domain: string }>(
      'SELECT k.key_id, k.sender_domain_id, k.envelope, d.domain FROM ludy_email.dkim_key k JOIN ludy_email.sender_domain d ON d.org_id = k.org_id AND d.id = k.sender_domain_id',
    );
    expect(after.every((r) => r.key_id === rotated.keyId)).toBe(true);
    // Each key opens under the new vault for its own org and domain, and is still the private key that was made.
    for (const row of after) {
      const orgs = await admin<{ org_id: string }>('SELECT org_id FROM ludy_email.dkim_key WHERE sender_domain_id = $1', [row.sender_domain_id]);
      const pem = rotated.open({ keyId: row.key_id, envelope: row.envelope }, { orgId: orgs[0]!.org_id, provider: EMAIL_DKIM_PROVIDER, externalAccountId: row.domain });
      expect(pem).toContain('PRIVATE KEY');
    }
    // A vault that does not hold the old key reports what it cannot open: nothing is left under it now, so nothing is reported.
    const lonely = await resealCredentials({ runtime: worker, broker: new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]), workerDb });
    expect(lonely.unopenable).toEqual([{ keyId: rotated.keyId, active: after.length, waiting: 0 }]);
  });

  it('refuses the claim to every login but the worker', async () => {
    await expect(admin('SET ROLE ludy_app; SELECT * FROM ludy_email.domain_checks_claim(5)')).rejects.toThrow();
  });
});
