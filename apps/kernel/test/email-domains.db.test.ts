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
import type { EmailFrom, EmailSenderDomain, EmailSenderDomainList, EmailTransactionalFrom } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { EMAIL_DKIM_PROVIDER, configureEmail, dnsNames, emailCommands, emailQueries, newDomainMaterial, type DnsTxtReader, type NewDomainMaterial } from '@ludy/mod-email';
import { resealCredentials } from '../src/credential-reseal.ts';
import { claimDueDomains, deferOffAppDomains, runEmailDomainChecks } from '../src/email-domain-check.ts';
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
  // (#12170) The From of the mail worker's transactional templates (the meeting follow-up): read as the system, as the worker does.
  const workerFrom = (who: Owner) => worker.query<EmailTransactionalFrom>('email.sender.transactional_from', {}, { actor: SYSTEM, orgId: who.orgId });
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
    // (#12170) A domain that is still pending is no sender of the worker's transactional mail.
    expect(await workerFrom(a)).toEqual({ sender: null });
    const found = await record(a, (await find(a, 'example.com'))!.id, GOOD);
    expect(found.status).toBe('verified');
    const verified = await find(a, 'example.com');
    expect(verified).toMatchObject({ status: 'verified', marketingReady: true, heldElsewhere: false, checkError: null });
    expect(verified?.verifiedAt).not.toBeNull();
    expect(verified?.checkedAt).not.toBeNull();
    expect(verified?.records.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(await from(a, 'marketing')).toMatchObject({ ok: true, address: 'no-reply@example.com', name: 'Công ty a', domain: 'example.com' });
    expect(await from(a, 'transactional')).toMatchObject({ ok: true, address: 'no-reply@example.com', domain: 'example.com' });
    // (#12170) The worker's transactional templates get the verified domain with its id and DKIM selector, so the worker signs the mail.
    expect(await workerFrom(a)).toEqual({
      sender: { address: 'no-reply@example.com', name: 'Công ty a', domain: 'example.com', senderDomainId: verified!.id, dkimSelector: materials.get(`${a.orgId}:example.com`)!.dkimSelector },
    });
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
    // (#12170) A failing domain never appears as the sender of the worker's transactional mail: the follow-up falls back to the deployment's sender.
    expect(await workerFrom(b)).toEqual({ sender: null });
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
    // An org that switched the Email app off is skipped by the sweep and releases its held domains.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(a.userId), orgId: a.orgId });
    await expect(find(a, 'moi.vn')).rejects.toMatchObject({ code: 'MODULE_OFF' });
    await age(empty.id);
    expect(await claimDueDomains(workerDb, 100)).toEqual([]);
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(a.userId), orgId: a.orgId });
    expect((await claimDueDomains(workerDb, 100)).map((c) => c.id).sort()).toEqual([empty.id, fresh.id].sort());
    expect(await find(a, 'moi.vn')).toMatchObject({ status: 'pending', verifiedAt: null });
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

  it('refuses the claim and deferral helpers to every login but the worker', async () => {
    await expect(admin('SET ROLE ludy_app; SELECT * FROM ludy_email.domain_checks_claim(5)')).rejects.toThrow();
    await expect(admin('SET ROLE ludy_app; SELECT ludy_email.domain_checks_defer_off(5)')).rejects.toThrow();
  });

  it('moves a verified domain to failing after 24h of DNS unavailability and releases failing holds after 7 days (#5511)', async () => {
    const owner1 = await newOwner('outage-1');
    const owner2 = await newOwner('outage-2');
    const d1 = await add(owner1, 'outage-release.vn');
    const d2 = await add(owner2, 'outage-release.vn');
    expect((await record(owner1, d1.id, GOOD)).status).toBe('verified');
    // First outage keeps verified and starts unavailable_since.
    const UNAVAIL = { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: true };
    expect((await record(owner1, d1.id, UNAVAIL)).status).toBe('verified');
    expect(await find(owner1, 'outage-release.vn')).toMatchObject({ status: 'verified', checkError: 'dns_unavailable' });
    const backdate = async (id: string, column: 'unavailable_since' | 'failing_since', interval: string) => {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
        await client.query(`UPDATE ludy_email.sender_domain SET ${column} = now() - $2::interval WHERE id = $1`, [id, interval]);
        await client.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
      } finally {
        await client.end();
      }
    };
    // After 24h of continuous DNS unavailability, status moves to failing and stops marketing.
    await backdate(d1.id, 'unavailable_since', '25 hours');
    expect((await record(owner1, d1.id, UNAVAIL)).status).toBe('failing');
    expect(await find(owner1, 'outage-release.vn')).toMatchObject({ status: 'failing', checkError: 'dns_unavailable', marketingReady: false });
    expect(await from(owner1, 'marketing')).toEqual({ ok: false, address: null, name: null, replyTo: null, domain: null, code: 'MARKETING_DOMAIN_REQUIRED' });
    // Still held while within 7 days of failing.
    expect((await record(owner2, d2.id, GOOD)).status).toBe('pending');
    expect(await find(owner2, 'outage-release.vn')).toMatchObject({ status: 'pending', heldElsewhere: true });
    // After 7 days of continuous failure, the hold is released to pending so owner2 can verify it.
    await backdate(d1.id, 'failing_since', '8 days');
    expect((await record(owner1, d1.id, BAD)).status).toBe('pending');
    expect(await find(owner1, 'outage-release.vn')).toMatchObject({ status: 'pending', verifiedAt: null, failingSince: null });
    expect((await record(owner2, d2.id, GOOD)).status).toBe('verified');
    expect(await find(owner2, 'outage-release.vn')).toMatchObject({ status: 'verified', heldElsewhere: false });
  });

  it('immediately releases domain holds when an org switches Email off (#5511)', async () => {
    const holder = await newOwner('off-holder');
    const claimant = await newOwner('off-claimant');
    const held = await add(holder, 'switch-off.vn');
    const waiting = await add(claimant, 'switch-off.vn');
    expect((await record(holder, held.id, GOOD)).status).toBe('verified');
    expect((await record(claimant, waiting.id, GOOD)).status).toBe('pending');
    expect((await find(claimant, 'switch-off.vn'))?.heldElsewhere).toBe(true);
    // Switching Email off releases holder's domain hold immediately so claimant can verify it.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(holder.userId), orgId: holder.orgId });
    expect((await record(claimant, waiting.id, GOOD)).status).toBe('verified');
    expect(await find(claimant, 'switch-off.vn')).toMatchObject({ status: 'verified', heldElsewhere: false });
    // Re-enabling Email shows holder's row reset to pending.
    await api.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asUser(holder.userId), orgId: holder.orgId });
    expect(await find(holder, 'switch-off.vn')).toMatchObject({ status: 'pending', verifiedAt: null, failingSince: null });
  });

  it('requires DKIM for marketing when MAIL_SPF_INCLUDE is unset (#5511)', async () => {
    const org = await newOwner('dkim-mkt');
    const d = await add(org, 'spf-only.vn');
    await record(org, d.id, { txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false });
    configureEmail({ spfInclude: null, deploymentFrom: 'Ludy <noreply@ludy.test>' });
    try {
      expect(await find(org, 'spf-only.vn')).toMatchObject({ status: 'verified', marketingReady: false });
      expect(await from(org, 'marketing')).toEqual({ ok: false, address: null, name: null, replyTo: null, domain: null, code: 'MARKETING_DOMAIN_REQUIRED' });
      expect(await from(org, 'transactional')).toMatchObject({ ok: true, domain: 'spf-only.vn' });
      configureEmail({ spfInclude: 'spf.provider.test', deploymentFrom: 'Ludy <noreply@ludy.test>' });
      expect(await find(org, 'spf-only.vn')).toMatchObject({ status: 'verified', marketingReady: true });
      expect(await from(org, 'marketing')).toMatchObject({ ok: true, domain: 'spf-only.vn' });
    } finally {
      configureEmail({ spfInclude: null, deploymentFrom: 'Ludy <noreply@ludy.test>' });
    }
  });

  it('pages through due domains with bounded concurrency and defers stale off-app rows (#5511)', async () => {
    // Drain any existing due rows first so counts are isolated.
    await claimDueDomains(workerDb, 100);
    const activeOrg = await newOwner('sweep-on');
    const offOrg = await newOwner('sweep-off');
    const added = await Promise.all(['s1.vn', 's2.vn', 's3.vn', 's4.vn', 's5.vn'].map((name) => add(activeOrg, name)));
    const offDomain = await add(offOrg, 's-off.vn');
    await api.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asUser(offOrg.userId), orgId: offOrg.orgId });
    await age(offDomain.id);
    const activeDomains = new Map<string, number>();
    let peakDomains = 0;
    const dns: DnsTxtReader = {
      readTxt: async (name) => {
        const domain = added.find((d) => d.records.some((r) => r.name === name))?.domain;
        if (domain) {
          activeDomains.set(domain, (activeDomains.get(domain) ?? 0) + 1);
          peakDomains = Math.max(peakDomains, activeDomains.size);
        }
        try {
          await new Promise((r) => setTimeout(r, 25));
          for (const d of added) {
            const rec = d.records.find((r) => r.name === name);
            if (rec) return { ok: true, values: [rec.purpose === 'spf' ? 'v=spf1 ip4:203.0.113.5 -all' : rec.value] };
          }
          return { ok: true, values: [] };
        } finally {
          if (domain) {
            const left = (activeDomains.get(domain) ?? 1) - 1;
            if (left > 0) activeDomains.set(domain, left);
            else activeDomains.delete(domain);
          }
        }
      },
    };
    const res = await runEmailDomainChecks({ runtime: worker, workerDb, dns, batchSize: 2, maxBatches: 5, concurrency: 2 });
    expect(res).toEqual({ checked: 5, failed: 0 });
    expect(peakDomains).toBe(2);
    // Off-app due row was deferred ahead so it is no longer due right away.
    const [deferred] = await admin<{ hours: string }>("SELECT round(extract(epoch FROM next_check_at - now()) / 3600)::text AS hours FROM ludy_email.sender_domain WHERE id = $1", [offDomain.id]);
    expect(Number(deferred?.hours)).toBeGreaterThanOrEqual(23);
    expect(await deferOffAppDomains(workerDb, 100)).toBe(0);
  });

  it('enforces the 20-domain per-org cap under concurrent adds (#5511)', async () => {
    const capOrg = await newOwner('cap-race');
    for (let i = 1; i <= 19; i++) {
      await add(capOrg, `cap-${String(i).padStart(2, '0')}.vn`);
    }
    const results = await Promise.allSettled([add(capOrg, 'cap-20.vn'), add(capOrg, 'cap-21.vn')]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: 'SENDER_DOMAIN_LIMIT', status: 409 });
    expect(await list(capOrg)).toHaveLength(20);
  });

  it('handles +include: SPF prefix, partial SPF timeout when TXT + DKIM pass, and confirmed DMARC removal during TXT timeout (#6276)', async () => {
    await claimDueDomains(workerDb, 100);
    const org = await newOwner('partial-dns');
    const added = await add(org, 'partial-dns.vn');
    const names = dnsNames('partial-dns.vn', materials.get(`${org.orgId}:partial-dns.vn`)!.dkimSelector);
    const published = (purpose: string) => added.records.find((r) => r.purpose === purpose)!.value;

    configureEmail({ spfInclude: 'spf.provider.test', deploymentFrom: 'Ludy <noreply@ludy.test>' });
    try {
      // 1. +include: verifies and SPF timeout alongside passing TXT + DKIM keeps domain verified without dns_unavailable.
      const plusIncludeDns: DnsTxtReader = {
        readTxt: async (name) => {
          if (name === names.verify) return { ok: true, values: [published('verify')] };
          if (name === names.spf) return { ok: true, values: ['v=spf1 +include:spf.provider.test ~all'] };
          if (name === names.dkim) return { ok: true, values: [published('dkim')] };
          if (name === names.dmarc) return { ok: true, values: [published('dmarc')] };
          return { ok: true, values: [] };
        },
      };
      expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: plusIncludeDns })).toEqual({ checked: 1, failed: 0 });
      expect(await find(org, 'partial-dns.vn')).toMatchObject({ status: 'verified', marketingReady: true, checkError: null });

      await age(added.id);
      const spfTimeoutDns: DnsTxtReader = {
        readTxt: async (name) => {
          if (name === names.spf) return { ok: false };
          return plusIncludeDns.readTxt(name);
        },
      };
      expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: spfTimeoutDns })).toEqual({ checked: 1, failed: 0 });
      const afterSpfTimeout = await find(org, 'partial-dns.vn');
      expect(afterSpfTimeout).toMatchObject({ status: 'verified', marketingReady: true, checkError: null });
      expect(afterSpfTimeout?.records.find((r) => r.purpose === 'spf')?.ok).toBeNull();

      // 2. TXT timeout retains dmarc_present while DMARC also times out, but clears dmarc_present on confirmed DMARC removal.
      await age(added.id);
      const txtAndDmarcTimeoutDns: DnsTxtReader = {
        readTxt: async (name) => {
          if (name === names.verify || name === names.dmarc) return { ok: false };
          return plusIncludeDns.readTxt(name);
        },
      };
      expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: txtAndDmarcTimeoutDns })).toEqual({ checked: 1, failed: 0 });
      expect(await find(org, 'partial-dns.vn')).toMatchObject({ status: 'verified', marketingReady: true, checkError: 'dns_unavailable' });

      await age(added.id);
      const txtTimeoutDmarcRemovedDns: DnsTxtReader = {
        readTxt: async (name) => {
          if (name === names.verify) return { ok: false };
          if (name === names.dmarc) return { ok: true, values: [] };
          return plusIncludeDns.readTxt(name);
        },
      };
      expect(await runEmailDomainChecks({ runtime: worker, workerDb, dns: txtTimeoutDmarcRemovedDns })).toEqual({ checked: 1, failed: 0 });
      const afterDmarcRemoved = await find(org, 'partial-dns.vn');
      expect(afterDmarcRemoved).toMatchObject({ status: 'verified', marketingReady: false, checkError: 'dns_unavailable' });
      expect(afterDmarcRemoved?.records.find((r) => r.purpose === 'dmarc')?.ok).toBe(false);
    } finally {
      configureEmail({ spfInclude: null, deploymentFrom: 'Ludy <noreply@ludy.test>' });
    }
  });

  it('notifies org owners and admins once per domain per day when a verified domain turns failing (#6612)', async () => {
    const owner = await newOwner('alert-owner');
    const otherOrg = await newOwner('alert-other');
    const adminUser = await (async () => {
      const tag = `alert-admin-${randomUUID().slice(0, 8)}`;
      const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
      await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [owner.orgId, userId, 'admin']);
      // Required notification: still delivered even if the admin muted this kind.
      await admin('INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, $3)', [owner.orgId, userId, 'email.domain_failing']);
      return userId;
    })();
    const memberUser = await (async () => {
      const tag = `alert-member-${randomUUID().slice(0, 8)}`;
      const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
      await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [owner.orgId, userId, 'member']);
      return userId;
    })();
    const viewerUser = await (async () => {
      const tag = `alert-viewer-${randomUUID().slice(0, 8)}`;
      const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
      await admin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [owner.orgId, userId, 'viewer']);
      return userId;
    })();

    const noticesFor = (orgId: string, subjectId: string) =>
      admin<{ user_id: string; kind: string; dedupe_key: string; subject_type: string; subject_id: string; detail: Record<string, string> }>(
        `SELECT user_id, kind, dedupe_key, subject_type, subject_id, detail
         FROM ludy_kernel.notification
         WHERE org_id = $1 AND kind = 'email.domain_failing' AND subject_id = $2
         ORDER BY user_id`,
        [orgId, subjectId],
      );

    // 1. A pending domain that fails DNS stays pending and stays silent.
    const pendingDomain = await add(owner, 'alert-pending.vn');
    expect((await record(owner, pendingDomain.id, BAD)).status).toBe('pending');
    expect(await noticesFor(owner.orgId, pendingDomain.id)).toHaveLength(0);

    // 2. A verified domain turning failing due to DNS mismatch notifies every owner and admin, skips member/viewer/other org, and leaks zero secrets.
    const mismatchDomain = await add(owner, 'alert-mismatch.vn');
    expect((await record(owner, mismatchDomain.id, GOOD)).status).toBe('verified');
    expect((await record(owner, mismatchDomain.id, BAD)).status).toBe('failing');

    const mismatchNotices = await noticesFor(owner.orgId, mismatchDomain.id);
    expect(mismatchNotices.map((n) => n.user_id).sort()).toEqual([owner.userId, adminUser].sort());
    expect(mismatchNotices.every((n) => n.user_id !== memberUser && n.user_id !== viewerUser && n.user_id !== otherOrg.userId)).toBe(true);
    for (const notice of mismatchNotices) {
      expect(notice.subject_type).toBe('email.sender_domain');
      expect(notice.subject_id).toBe(mismatchDomain.id);
      expect(notice.detail).toEqual({ domain: 'alert-mismatch.vn', reason: 'dns_mismatch' });
    }
    const verifyValue = mismatchDomain.records.find((r) => r.purpose === 'verify')?.value ?? '';
    const serialized = JSON.stringify(mismatchNotices);
    expect(serialized).not.toContain('PRIVATE KEY');
    if (verifyValue) expect(serialized).not.toContain(verifyValue);
    expect(await admin('SELECT 1 FROM ludy_kernel.notification WHERE org_id = $1 AND kind = $2', [otherOrg.orgId, 'email.domain_failing'])).toHaveLength(0);

    // 3. Repeat checks while failing and re-failing on the same UTC day do not create duplicates.
    expect((await record(owner, mismatchDomain.id, BAD)).status).toBe('failing');
    expect(await noticesFor(owner.orgId, mismatchDomain.id)).toHaveLength(2);
    expect((await record(owner, mismatchDomain.id, GOOD)).status).toBe('verified');
    expect((await record(owner, mismatchDomain.id, BAD)).status).toBe('failing');
    expect(await noticesFor(owner.orgId, mismatchDomain.id)).toHaveLength(2);

    // 4. Prolonged DNS unavailability (>= 24h) moving a verified domain to failing notifies with reason 'dns_unavailable'.
    const outageDomain = await add(owner, 'alert-outage.vn');
    expect((await record(owner, outageDomain.id, GOOD)).status).toBe('verified');
    const UNAVAIL = { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: true };
    expect((await record(owner, outageDomain.id, UNAVAIL)).status).toBe('verified');
    expect(await noticesFor(owner.orgId, outageDomain.id)).toHaveLength(0);

    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
      await client.query(`UPDATE ludy_email.sender_domain SET unavailable_since = now() - interval '25 hours' WHERE id = $1`, [outageDomain.id]);
      await client.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
    } finally {
      await client.end();
    }
    expect((await record(owner, outageDomain.id, UNAVAIL)).status).toBe('failing');
    const outageNotices = await noticesFor(owner.orgId, outageDomain.id);
    expect(outageNotices.map((n) => n.user_id).sort()).toEqual([owner.userId, adminUser].sort());
    for (const notice of outageNotices) {
      expect(notice.detail).toEqual({ domain: 'alert-outage.vn', reason: 'dns_unavailable' });
    }
  });
});
