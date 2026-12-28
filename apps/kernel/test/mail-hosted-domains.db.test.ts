// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL 17 integration tests for Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// hosted custom-domain registration, sealed DKIM storage & rotation reseal, worker DNS verification sweep
// (MX/SPF/DKIM/DMARC, cross-org held_elsewhere, verified -> failing), and company mailbox lifecycle
// (create with zero initialPassword persistence, aliases, suspend/resume, R3 MFA transfer, domain removal).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  createSandboxProvisioningAdapter,
  type DnsMxAnswer,
  type DnsRecordReader,
  type DnsTxtAnswer,
} from '@ludy/mail';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { resealCredentials } from '../src/credential-reseal.ts';
import { runMailDomainChecks } from '../src/mail-domain-check.ts';
import {
  createHostedMailboxRpc,
  listHostedDomainsRpc,
  listHostedMailboxesRpc,
  registerHostedDomainRpc,
  removeHostedDomainRpc,
  resumeHostedMailboxRpc,
  setHostedMailboxAliasesRpc,
  suspendHostedMailboxRpc,
  transferHostedMailboxRpc,
  verifyHostedDomainRpc,
} from '../src/mail-hosted-rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface FakeDnsZone {
  mx: Map<string, Array<{ priority: number; exchange: string }>>;
  txt: Map<string, string[]>;
  unavailable: boolean;
}

function createFakeDns(zone: FakeDnsZone): DnsRecordReader {
  return {
    async readMx(name: string): Promise<DnsMxAnswer> {
      if (zone.unavailable) return { ok: false };
      return { ok: true, records: zone.mx.get(name.toLowerCase()) ?? [] };
    },
    async readTxt(name: string): Promise<DnsTxtAnswer> {
      if (zone.unavailable) return { ok: false };
      return { ok: true, values: zone.txt.get(name.toLowerCase()) ?? [] };
    },
  };
}

suite('Ludy Mail Phase 2 Slice 5b hosted domains & company mailbox lifecycle (#13551)', () => {
  const dbName = `ludy_test_mail_hosted_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vaultKeys = [parseVaultKey(randomBytes(32).toString('base64'))];
  let vault = new CredentialVault(vaultKeys);
  const provisioning = createSandboxProvisioningAdapter();
  const dnsZone: FakeDnsZone = { mx: new Map(), txt: new Map(), unavailable: false };
  const fakeDns = createFakeDns(dnsZone);

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const rpcDeps = () => ({
    runtime: api,
    broker: vault,
    provisioning,
    dns: fakeDns,
    defaults: { mxTarget: 'mx.ludy-test.vn', spfInclude: '_spf.ludy-test.vn' },
  });

  async function adminQuery<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  }

  async function forceDue(hostedDomainId: string): Promise<void> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE ludy_mail.hosted_domain DISABLE TRIGGER b_hosted_domain_guard');
      await client.query(
        `UPDATE ludy_mail.hosted_domain
         SET next_check_at = now() - interval '2 minutes',
             checked_at = now() - interval '2 hours',
             check_requested_at = NULL
         WHERE id = $1`,
        [hostedDomainId],
      );
      await client.query('ALTER TABLE ludy_mail.hosted_domain ENABLE ALWAYS TRIGGER b_hosted_domain_guard');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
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

    const uApp = new URL(adminUrl);
    uApp.username = 'ludy_app';
    uApp.password = 'test-app-pw';
    appPool = createPool({ connectionString: uApp.toString(), max: 4 });

    const uWorker = new URL(adminUrl);
    uWorker.username = 'ludy_worker';
    uWorker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: uWorker.toString(), max: 4 });
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('registers domain, verifies MX/SPF/DKIM/DMARC via worker, runs mailbox lifecycle with zero secret leakage, and reseals DKIM keys', async () => {
    const appDb = createDb(appPool);
    const ownerA = await upsertIdentity(appDb, {
      issuer: 'hosted-e2e',
      subject: 'owner-a',
      email: 'owner-a@hosted-e2e.test',
      name: 'Owner A',
    });
    const ownerB = await upsertIdentity(appDb, {
      issuer: 'hosted-e2e',
      subject: 'owner-b',
      email: 'owner-b@hosted-e2e.test',
      name: 'Owner B',
    });
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), 'Org Hosted A');
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), 'Org Hosted B');

    // 1. Register custom domain for Org A.
    const domainView = await registerHostedDomainRpc(rpcDeps(), orgA, asUser(ownerA), {
      domain: 'congty-a.example.com',
    });
    expect(domainView.status).toBe('pending');
    expect(domainView.mxTarget).toBe('mx.ludy-test.vn');
    expect(domainView.spfInclude).toBe('_spf.ludy-test.vn');
    expect(domainView.records.map((r) => r.purpose)).toEqual(['mx', 'spf', 'dkim', 'dmarc']);

    // Sealed DKIM envelope exists in definer-only ludy_mail.hosted_dkim_key and never leaks plaintext PEM.
    const dkimRows = await adminQuery<{ key_id: string; envelope: Buffer }>(
      'SELECT key_id, envelope FROM ludy_mail.hosted_dkim_key WHERE org_id = $1 AND hosted_domain_id = $2',
      [orgA, domainView.id],
    );
    expect(dkimRows).toHaveLength(1);
    expect(dkimRows[0]!.envelope.toString('utf8')).not.toContain('BEGIN PRIVATE KEY');

    // Cannot create mailbox before domain is verified.
    await expect(
      createHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
        hostedDomainId: domainView.id,
        localPart: 'sales',
        displayName: 'Sales',
        memberRole: 'manager',
      }),
    ).rejects.toMatchObject({ code: 'HOSTED_DOMAIN_NOT_VERIFIED' });

    // 2. Publish expected MX/SPF/DKIM/DMARC records in fake DNS and run worker sweep.
    const dkimRec = domainView.records.find((r) => r.purpose === 'dkim')!;
    dnsZone.mx.set('congty-a.example.com', [{ priority: 10, exchange: 'mx.ludy-test.vn' }]);
    dnsZone.txt.set('congty-a.example.com', ['v=spf1 include:_spf.ludy-test.vn ~all']);
    dnsZone.txt.set(dkimRec.name.toLowerCase(), [dkimRec.value]);
    dnsZone.txt.set('_dmarc.congty-a.example.com', ['v=DMARC1; p=quarantine; rua=mailto:dmarc@congty-a.example.com']);

    const verifyResp = await verifyHostedDomainRpc(rpcDeps(), orgA, asUser(ownerA), { id: domainView.id });
    expect(verifyResp.queued).toBe(true);
    expect(verifyResp.liveCheck?.allVerified).toBe(true);

    const sweep = await runMailDomainChecks({ runtime: worker, workerDb, dns: fakeDns });
    expect(sweep.checked).toBeGreaterThanOrEqual(1);
    expect(sweep.failed).toBe(0);

    const listedAfterVerify = await listHostedDomainsRpc(rpcDeps(), orgA, asUser(ownerA));
    const verifiedDomain = listedAfterVerify.domains.find((d) => d.id === domainView.id)!;
    expect(verifiedDomain.status).toBe('verified');
    expect(verifiedDomain.mxVerified).toBe(true);
    expect(verifiedDomain.spfVerified).toBe(true);
    expect(verifiedDomain.dkimVerified).toBe(true);
    expect(verifiedDomain.dmarcVerified).toBe(true);

    // 3. Cross-org claim guard: Org B registering the same domain stays pending with heldElsewhere = true.
    const domainB = await registerHostedDomainRpc(rpcDeps(), orgB, asUser(ownerB), {
      domain: 'congty-a.example.com',
    });
    const dkimRecB = domainB.records.find((r) => r.purpose === 'dkim')!;
    dnsZone.txt.set(dkimRecB.name.toLowerCase(), [dkimRecB.value]);
    await forceDue(domainB.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: fakeDns });
    const listedB = await listHostedDomainsRpc(rpcDeps(), orgB, asUser(ownerB));
    const foundB = listedB.domains.find((d) => d.id === domainB.id)!;
    expect(foundB.status).toBe('pending');
    expect(foundB.heldElsewhere).toBe(true);

    // Org B can remove its unused pending domain cleanly (wipes hosted_dkim_key).
    await removeHostedDomainRpc(rpcDeps(), orgB, asUser(ownerB), { id: domainB.id });
    const dkimRowsB = await adminQuery('SELECT 1 FROM ludy_mail.hosted_dkim_key WHERE org_id = $1', [orgB]);
    expect(dkimRowsB).toHaveLength(0);

    // 4. Create company mailboxes on Org A's verified domain with a sentinel initialPassword.
    const sentinelPassword = `Secret-Init-Pass-${randomUUID()}`;
    const salesBox = await createHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domainView.id,
      localPart: 'sales',
      displayName: 'Phòng Kinh doanh',
      initialPassword: sentinelPassword,
      memberRole: 'manager',
    });
    expect(salesBox.emailAddress).toBe('sales@congty-a.example.com');
    expect(salesBox.status).toBe('active');
    expect(JSON.stringify(salesBox)).not.toContain(sentinelPassword);

    // Verify zero initialPassword in DB tables, audit_event, and outbox_event.
    const auditHits = await adminQuery(
      `SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`,
      [orgA, `%${sentinelPassword}%`],
    );
    const outboxHits = await adminQuery(
      `SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND payload::text LIKE $2`,
      [orgA, `%${sentinelPassword}%`],
    );
    expect(auditHits).toHaveLength(0);
    expect(outboxHits).toHaveLength(0);

    // Create second mailbox for offboarding transfer.
    const opsBox = await createHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domainView.id,
      localPart: 'ops',
      displayName: 'Vận hành',
      memberRole: 'manager',
    });

    // 5. Set aliases, suspend, resume.
    const aliased = await setHostedMailboxAliasesRpc(rpcDeps(), orgA, asUser(ownerA), {
      mailboxId: salesBox.id,
      aliases: ['kinhdoanh@congty-a.example.com', 'info@congty-a.example.com'],
      operatorManaged: false,
    });
    expect(aliased.aliases).toEqual(['info@congty-a.example.com', 'kinhdoanh@congty-a.example.com']);

    const suspended = await suspendHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
      mailboxId: salesBox.id,
      reason: 'Temporary hold',
      operatorManaged: false,
    });
    expect(suspended.status).toBe('suspended');

    const resumed = await resumeHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
      mailboxId: salesBox.id,
      operatorManaged: false,
    });
    expect(resumed.status).toBe('active');

    // 6. Transfer requires fresh MFA (R3), then succeeds.
    await expect(
      transferHostedMailboxRpc(rpcDeps(), orgA, asUser(ownerA), {
        sourceMailboxId: salesBox.id,
        targetMailboxId: opsBox.id,
        mode: 'alias_and_suspend',
        suspendSource: true,
        addSourceAsAlias: true,
        operatorManaged: false,
      }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const transferred = await transferHostedMailboxRpc(rpcDeps(), orgA, asMfa(ownerA), {
      sourceMailboxId: salesBox.id,
      targetMailboxId: opsBox.id,
      mode: 'alias_and_suspend',
      suspendSource: true,
      addSourceAsAlias: true,
      operatorManaged: false,
    });
    expect(transferred.sourceSuspended).toBe(true);
    expect(transferred.aliasAdded).toBe(true);

    const allMailboxes = await listHostedMailboxesRpc(rpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domainView.id,
      includeDisconnected: false,
      limit: 200,
    });
    const refreshedOps = allMailboxes.mailboxes.find((m) => m.id === opsBox.id)!;
    const refreshedSales = allMailboxes.mailboxes.find((m) => m.id === salesBox.id)!;
    expect(refreshedSales.status).toBe('suspended');
    expect(refreshedSales.transferredToMailboxId).toBe(opsBox.id);
    expect(refreshedOps.aliases).toContain('sales@congty-a.example.com');

    // Cannot remove domain while company mailboxes still exist.
    await expect(
      removeHostedDomainRpc(rpcDeps(), orgA, asUser(ownerA), { id: domainView.id }),
    ).rejects.toMatchObject({ code: 'HOSTED_DOMAIN_HAS_MAILBOXES' });

    // 7. Breaking DNS transitions verified -> failing.
    dnsZone.mx.set('congty-a.example.com', []);
    await forceDue(domainView.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: fakeDns });
    const failingList = await listHostedDomainsRpc(rpcDeps(), orgA, asUser(ownerA));
    expect(failingList.domains.find((d) => d.id === domainView.id)?.status).toBe('failing');

    // 8. CREDENTIAL_KEY rotation reseals ludy_mail.hosted_dkim_key to the new keyId.
    const newKey = parseVaultKey(randomBytes(32).toString('base64'));
    vault = new CredentialVault([newKey, ...vaultKeys]);
    const reseal = await resealCredentials({ runtime: worker, broker: vault, workerDb });
    expect(reseal.failed).toBe(0);
    expect(reseal.resealed).toBeGreaterThanOrEqual(1);
    const rotated = await adminQuery<{ key_id: string }>(
      'SELECT key_id FROM ludy_mail.hosted_dkim_key WHERE org_id = $1 AND hosted_domain_id = $2',
      [orgA, domainView.id],
    );
    expect(rotated[0]?.key_id).toBe(newKey.id);
  });
});
