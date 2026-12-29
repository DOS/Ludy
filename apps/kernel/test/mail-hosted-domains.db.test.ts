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
import { EXTERNAL_ORG_SYNC_ACTOR, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  ProvisioningError,
  StalwartMailboxProvisioningAdapter,
  createExternalImapProvisioningAdapter,
  createSandboxProvisioningAdapter,
  type DnsMxAnswer,
  type DnsRecordReader,
  type DnsTxtAnswer,
  type MailboxProvisioningAdapter,
} from '@ludy/mail';
import { CredentialVault, Runtime, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { resealCredentials } from '../src/credential-reseal.ts';
import { runMailDomainChecks } from '../src/mail-domain-check.ts';
import { runMailHostedRevokeJob } from '../src/mail-hosted-revoke.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import {
  createHostedMailboxRpc,
  listHostedDomainsRpc,
  listHostedMailboxesRpc,
  registerHostedDomainRpc,
  removeHostedDomainRpc,
  resetHostedMailboxPasswordRpc,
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

  it('hardens #13566: non-member admin archive_copy folder RLS, transfer FOR UPDATE active target check, and durable revocation on 7-day release, member offboarding, and org purge', async () => {
    const appDb = createDb(appPool);
    const localProv = createSandboxProvisioningAdapter();
    const localZone: FakeDnsZone = { mx: new Map(), txt: new Map(), unavailable: false };
    const localDns = createFakeDns(localZone);
    const localRpcDeps = () => ({
      runtime: api,
      broker: vault,
      provisioning: localProv,
      dns: localDns,
      defaults: { mxTarget: 'mx.ludy-hardening.vn', spfInclude: '_spf.ludy-hardening.vn' },
    });

    const addMember = async (
      orgId: string,
      ownerId: string,
      email: string,
      userId: string,
      role: 'admin' | 'member' | 'viewer',
    ) => {
      const { acceptPath } = await api.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email, role },
        { actor: asMfa(ownerId), orgId },
      );
      await api.executeOrgless(
        'kernel.member.invite.accept',
        { token: acceptPath.split('#')[1] },
        { actor: asUser(userId) },
      );
    };

    const ownerA = await upsertIdentity(appDb, {
      issuer: 'hosted-13566',
      subject: 'owner-a',
      email: 'owner-a@hosted-13566.test',
      name: 'Owner A',
    });
    const adminNonMember = await upsertIdentity(appDb, {
      issuer: 'hosted-13566',
      subject: 'admin-non-member',
      email: 'admin-nm@hosted-13566.test',
      name: 'Admin Non-Member',
    });
    const departingMember = await upsertIdentity(appDb, {
      issuer: 'hosted-13566',
      subject: 'departing-member',
      email: 'departing@hosted-13566.test',
      name: 'Departing Member',
    });
    const ownerB = await upsertIdentity(appDb, {
      issuer: 'hosted-13566',
      subject: 'owner-b',
      email: 'owner-b@hosted-13566.test',
      name: 'Owner B',
    });

    const { orgId: orgA } = await createOrg(api, asUser(ownerA), 'Hardening Org A');
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), 'Hardening Org B');
    await addMember(orgA, ownerA, 'admin-nm@hosted-13566.test', adminNonMember, 'admin');
    await addMember(orgA, ownerA, 'departing@hosted-13566.test', departingMember, 'member');

    // Register & verify two hosted domains for Org A.
    const domain1 = await registerHostedDomainRpc(localRpcDeps(), orgA, asUser(ownerA), {
      domain: 'hardening-1.example.com',
    });
    const domain2 = await registerHostedDomainRpc(localRpcDeps(), orgA, asUser(ownerA), {
      domain: 'hardening-2.example.com',
    });
    for (const dom of [domain1, domain2]) {
      const dkimRec = dom.records.find((r) => r.purpose === 'dkim')!;
      localZone.mx.set(dom.domain, [{ priority: 10, exchange: 'mx.ludy-hardening.vn' }]);
      localZone.txt.set(dom.domain, ['v=spf1 include:_spf.ludy-hardening.vn ~all']);
      localZone.txt.set(dkimRec.name.toLowerCase(), [dkimRec.value]);
      localZone.txt.set(`_dmarc.${dom.domain}`, [`v=DMARC1; p=quarantine; rua=mailto:dmarc@${dom.domain}`]);
      await forceDue(dom.id);
    }
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });

    // Create mailboxes owned/managed by ownerA (adminNonMember is NOT in ludy_mail.mailbox_member).
    const srcBox = await createHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domain1.id,
      localPart: 'an',
      displayName: 'An',
      assignUserId: departingMember,
      memberRole: 'sender',
    });
    const dstBox = await createHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domain2.id,
      localPart: 'archive-mgr',
      displayName: 'Archive Mgr',
      memberRole: 'manager',
    });
    const soloBox = await createHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domain1.id,
      localPart: 'solo',
      displayName: 'Solo Staff',
      assignUserId: departingMember,
      memberRole: 'manager',
    });

    // Item 1: non-member org admin can run archive_copy transfer and materialize Archive/an on dstBox.
    const nonMemberRows = await adminQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_mail.mailbox_member WHERE org_id = $1 AND mailbox_id = $2 AND user_id = $3',
      [orgA, dstBox.id, adminNonMember],
    );
    expect(Number(nonMemberRows[0]?.n ?? 0)).toBe(0);

    const archiveTransfer = await transferHostedMailboxRpc(localRpcDeps(), orgA, asMfa(adminNonMember), {
      sourceMailboxId: srcBox.id,
      targetMailboxId: dstBox.id,
      mode: 'archive_copy',
      suspendSource: false,
      addSourceAsAlias: true,
      operatorManaged: false,
    });
    expect(archiveTransfer.mode).toBe('archive_copy');
    expect(archiveTransfer.archiveFolderName).toBe('Archive/an');

    const archiveFolders = await adminQuery<{ name: string; kind: string }>(
      `SELECT name, kind FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 AND name = 'Archive/an'`,
      [orgA, dstBox.id],
    );
    expect(archiveFolders).toEqual([{ name: 'Archive/an', kind: 'archive' }]);

    // Running archive_copy a second time as the same non-member admin hits the ON CONFLICT DO NOTHING path
    // and must still succeed under PG17 RLS (no SELECT policy violation).
    const repeatArchiveTransfer = await transferHostedMailboxRpc(localRpcDeps(), orgA, asMfa(adminNonMember), {
      sourceMailboxId: srcBox.id,
      targetMailboxId: dstBox.id,
      mode: 'archive_copy',
      suspendSource: false,
      addSourceAsAlias: true,
      operatorManaged: false,
    });
    expect(repeatArchiveTransfer.archiveFolderName).toBe('Archive/an');

    // Item 2: mail.hosted_mailbox.transfer re-checks target.status !== 'active' under FOR UPDATE.
    await suspendHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: dstBox.id,
      reason: 'Suspended mid-race',
      operatorManaged: false,
    });
    await expect(
      api.execute(
        'mail.hosted_mailbox.transfer',
        {
          sourceMailboxId: srcBox.id,
          targetMailboxId: dstBox.id,
          mode: 'alias_and_suspend',
          suspendSource: true,
          addSourceAsAlias: false,
          operatorManaged: false,
        },
        { actor: asMfa(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'HOSTED_MAILBOX_TARGET_INACTIVE', status: 409 });

    // Resume dstBox for subsequent revocation tests.
    await resumeHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: dstBox.id,
      operatorManaged: false,
    });

    // Item 3b: member_remove on a hosted mailbox immediately marks hosted_revoke_requested_at and emits rotation;
    // then real kernel.member.remove cascade-deletes mailbox_member rows via FK, firing
    // z_mailbox_member_mark_hosted_revoke so mail.mailbox.revoke_for_member picks up every hosted
    // mailbox the departed member accessed, suspends zero-member mailboxes, and queues durable rotation.
    // Remove ownerA from soloBox so departingMember is its sole remaining member.
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: soloBox.id, userId: ownerA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const soloMarkedAfterManualRemove = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloBox.id],
    );
    expect(soloMarkedAfterManualRemove[0]?.hosted_revoke_requested_at).not.toBeNull();

    await api.execute(
      'kernel.member.remove',
      { userId: departingMember },
      { actor: asMfa(ownerA), orgId: orgA },
    );
    const revokeRes = await worker.execute<{
      userId: string;
      hostedRevokeCount?: number;
      hostedSuspendedCount?: number;
    }>(
      'mail.mailbox.revoke_for_member',
      { userId: departingMember },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId: orgA },
    );
    expect(revokeRes.hostedRevokeCount).toBe(2);
    expect(revokeRes.hostedSuspendedCount).toBe(1);

    // Marker stays set until runMailHostedRevokeJob succeeds (durable across Stalwart outages).
    const markedBeforeWorker = await adminQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_mail.mailbox_account
       WHERE id = ANY($1::uuid[]) AND hosted_revoke_requested_at IS NOT NULL`,
      [[srcBox.id, soloBox.id]],
    );
    expect(Number(markedBeforeWorker[0]?.n ?? 0)).toBe(2);

    const remainingDeparting = await adminQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_mail.mailbox_member WHERE org_id = $1 AND user_id = $2',
      [orgA, departingMember],
    );
    expect(Number(remainingDeparting[0]?.n ?? 0)).toBe(0);

    const offboardEvents = await adminQuery<{ payload: { userId: string; mailboxIds: string[]; suspendMailboxIds: string[] } }>(
      `SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'mail.hosted_mailbox.member_offboard_revoke_requested'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    expect(offboardEvents).toHaveLength(1);
    const offboardPayload = offboardEvents[0]!.payload;
    expect(offboardPayload.mailboxIds.sort()).toEqual([srcBox.id, soloBox.id].sort());
    expect(offboardPayload.suspendMailboxIds).toEqual([soloBox.id]);
    expect(JSON.stringify(offboardPayload)).not.toContain('@');

    const memberOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId: orgA,
        userId: departingMember,
        mailboxIds: offboardPayload.mailboxIds,
        suspendMailboxIds: offboardPayload.suspendMailboxIds,
      },
    );
    expect(memberOutcome).toMatchObject({ rotatedCount: 2, suspendedCount: 1 });
    expect(localProv.getMailbox(srcBox.emailAddress)?.passwordRotationCount).toBe(1);
    expect(localProv.getMailbox(srcBox.emailAddress)?.status).toBe('active');
    expect(localProv.getMailbox(soloBox.emailAddress)?.passwordRotationCount).toBe(1);
    expect(localProv.getMailbox(soloBox.emailAddress)?.status).toBe('suspended');

    // After worker succeeds, hosted_revoke_requested_at is cleared and active mailbox managers are notified.
    const markedAfterWorker = await adminQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_mail.mailbox_account
       WHERE id = ANY($1::uuid[]) AND hosted_revoke_requested_at IS NOT NULL`,
      [[srcBox.id, soloBox.id]],
    );
    expect(Number(markedAfterWorker[0]?.n ?? 0)).toBe(0);
    const managerNotices = await adminQuery<{ user_id: string; kind: string }>(
      `SELECT user_id, kind FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = 'mail.hosted_mailbox_password_rotated' AND subject_id = $2`,
      [orgA, srcBox.id],
    );
    expect(managerNotices).toEqual([{ user_id: ownerA, kind: 'mail.hosted_mailbox_password_rotated' }]);

    // Admin password reset RPC rotates Stalwart password without ever persisting the secret in DB/audit/outbox.
    const adminResetSecret = 'admin-reset-pass-fixture-1234';
    const resetResult = await resetHostedMailboxPasswordRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: srcBox.id,
      newPassword: adminResetSecret,
      reason: 'Re-issue credentials after member offboarding',
    });
    expect(resetResult.mailboxId).toBe(srcBox.id);
    expect(localProv.getMailbox(srcBox.emailAddress)?.passwordRotationCount).toBe(2);
    const leakedAudit = await adminQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`,
      [orgA, `%${adminResetSecret}%`],
    );
    expect(Number(leakedAudit[0]?.n ?? 0)).toBe(0);

    // A delayed/retried member_offboard job after admin password reset must skip srcBox (never overwrite reset).
    const delayedRetryOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId: orgA,
        userId: departingMember,
        mailboxIds: [srcBox.id],
        suspendMailboxIds: [],
      },
    );
    expect(delayedRetryOutcome).toMatchObject({ rotatedCount: 0, suspendedCount: 0 });
    expect(localProv.getMailbox(srcBox.emailAddress)?.passwordRotationCount).toBe(2);

    // Operator-managed external_imap: member_offboard must NOT clear hosted_revoke_requested_at or claim automatic
    // rotation; it keeps the marker and writes a distinct manual_required manager notice.
    const extProv = createExternalImapProvisioningAdapter();
    const extDomain = await registerHostedDomainRpc(
      { ...localRpcDeps(), provisioning: extProv },
      orgA,
      asUser(ownerA),
      { domain: 'ext-hardening.example.com' },
    );
    const extDkimRec = extDomain.records.find((r) => r.purpose === 'dkim')!;
    localZone.mx.set(extDomain.domain, [{ priority: 10, exchange: 'mx.ludy-hardening.vn' }]);
    localZone.txt.set(extDomain.domain, ['v=spf1 include:_spf.ludy-hardening.vn ~all']);
    localZone.txt.set(extDkimRec.name.toLowerCase(), [extDkimRec.value]);
    localZone.txt.set(`_dmarc.${extDomain.domain}`, [`v=DMARC1; p=quarantine; rua=mailto:dmarc@${extDomain.domain}`]);
    await forceDue(extDomain.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });

    const extBox = await createHostedMailboxRpc(
      { ...localRpcDeps(), provisioning: extProv },
      orgA,
      asUser(ownerA),
      { hostedDomainId: extDomain.id, localPart: 'ops', displayName: 'Ext Ops', memberRole: 'manager' },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: extBox.id, userId: adminNonMember, role: 'sender' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: extBox.id, userId: adminNonMember },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // Simulate a separate worker process with an empty in-memory external_imap adapter AND Mail switched OFF.
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asMfa(ownerA), orgId: orgA });
    const extOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: createExternalImapProvisioningAdapter() },
      {
        kind: 'member_offboard',
        orgId: orgA,
        userId: adminNonMember,
        mailboxIds: [extBox.id],
        suspendMailboxIds: [],
      },
    );
    expect(extOutcome).toMatchObject({ rotatedCount: 0, suspendedCount: 0 });
    const extMarkerAfter = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [extBox.id],
    );
    expect(extMarkerAfter[0]?.hosted_revoke_requested_at).not.toBeNull();
    const extNotices = await adminQuery<{ user_id: string; detail: { mode?: string } }>(
      `SELECT user_id, detail FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = 'mail.hosted_mailbox_password_rotated' AND subject_id = $2`,
      [orgA, extBox.id],
    );
    expect(extNotices).toEqual([{ user_id: ownerA, detail: expect.objectContaining({ mode: 'manual_required' }) }]);
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: true }, { actor: asMfa(ownerA), orgId: orgA });

    // Self-removal RLS test: a member-role mailbox manager removing themselves must still set
    // hosted_revoke_requested_at BEFORE deleting their membership row, and split-process sandbox worker
    // rehydration must succeed on an empty in-memory sandbox adapter.
    const selfMgr = await upsertIdentity(appDb, {
      issuer: 'hosted-13566',
      subject: 'self-mgr',
      email: 'self-mgr@hosted-13566.test',
      name: 'Self Manager',
    });
    await addMember(orgA, ownerA, 'self-mgr@hosted-13566.test', selfMgr, 'member');
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: srcBox.id, userId: selfMgr, role: 'manager' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: srcBox.id, userId: selfMgr },
      { actor: asUser(selfMgr), orgId: orgA },
    );
    const srcMarkedBySelf = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [srcBox.id],
    );
    expect(srcMarkedBySelf[0]?.hosted_revoke_requested_at).not.toBeNull();
    // Separate worker process with fresh empty sandbox adapter rehydrates srcBox and rotates cleanly.
    const splitWorkerSandbox = createSandboxProvisioningAdapter();
    const splitOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: splitWorkerSandbox },
      {
        kind: 'member_offboard',
        orgId: orgA,
        userId: selfMgr,
        mailboxIds: [srcBox.id],
        suspendMailboxIds: [],
      },
    );
    expect(splitOutcome).toMatchObject({ rotatedCount: 1, suspendedCount: 0 });
    expect(splitWorkerSandbox.getMailbox(srcBox.emailAddress)?.passwordRotationCount).toBe(1);

    // External org sync member revocation must emit kernel.member.removed so mail.mailbox.revoke_for_member
    // suspends a memberless hosted mailbox and queues durable Stalwart credential rotation.
    const syncBox = await createHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      hostedDomainId: domain2.id,
      localPart: 'sync-solo',
      displayName: 'Sync Solo',
      assignUserId: selfMgr,
      memberRole: 'manager',
    });
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: syncBox.id, userId: ownerA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminQuery(
      `INSERT INTO ludy_kernel.org_external_link (org_id, external_issuer, external_org_id, external_slug, status)
       VALUES ($1, 'https://ext-sync.test', 'ext-org-a', 'ext-org-a', 'active')`,
      [orgA],
    );
    await worker.execute(
      'kernel.org.sync_external_system',
      {
        action: 'revoke_member',
        trigger: 'webhook',
        externalIssuer: 'https://ext-sync.test',
        externalOrgId: 'ext-org-a',
        userId: selfMgr,
      },
      { actor: EXTERNAL_ORG_SYNC_ACTOR, orgId: orgA },
    );
    const extSyncRemovedEvents = await adminQuery<{ payload: { userId?: string; oldRole?: string } }>(
      `SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'kernel.member.removed' AND payload->>'userId' = $2`,
      [orgA, selfMgr],
    );
    expect(extSyncRemovedEvents).toHaveLength(1);
    const syncRevokeRes = await worker.execute<{ hostedRevokeCount?: number; hostedSuspendedCount?: number }>(
      'mail.mailbox.revoke_for_member',
      { userId: selfMgr },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId: orgA },
    );
    expect(syncRevokeRes).toMatchObject({ hostedRevokeCount: 1, hostedSuspendedCount: 1 });
    const syncWorkerOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId: orgA,
        userId: selfMgr,
        mailboxIds: [syncBox.id],
        suspendMailboxIds: [syncBox.id],
      },
    );
    expect(syncWorkerOutcome).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(syncBox.emailAddress)?.status).toBe('suspended');

    // Stalwart transfer commit-failure compensation: if DB commit fails after Stalwart transferMailbox,
    // rollbackTransfer removes the newly added alias from target, restores source's primary email, and resumes source.
    const stalwartPrincipals = new Map<string, { emails: string[]; disabledPermissions: string[] }>([
      [srcBox.emailAddress, { emails: [srcBox.emailAddress], disabledPermissions: [] }],
      [dstBox.emailAddress, { emails: [dstBox.emailAddress], disabledPermissions: [] }],
    ]);
    const stalwartMock = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'test-operator-token-comp' },
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
        const addr = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        const p = stalwartPrincipals.get(addr);
        if (!p) return new Response(JSON.stringify({ error: 'notFound' }), { status: 404, headers: { 'content-type': 'application/json' } });
        if (method === 'GET') {
          return new Response(JSON.stringify({ data: { name: addr, emails: [...p.emails] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'PATCH' && Array.isArray(body)) {
          for (const op of body as Array<{ action: string; field: string; value: string }>) {
            if (op.field === 'emails' && op.action === 'removeItem') {
              p.emails = p.emails.filter((e) => e !== op.value);
            } else if (op.field === 'emails' && op.action === 'addItem') {
              if (!p.emails.includes(op.value)) p.emails.push(op.value);
            } else if (op.field === 'disabledPermissions' && op.action === 'addItem') {
              if (!p.disabledPermissions.includes(op.value)) p.disabledPermissions.push(op.value);
            } else if (op.field === 'disabledPermissions' && op.action === 'removeItem') {
              p.disabledPermissions = p.disabledPermissions.filter((perm) => perm !== op.value);
            }
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    // Temporarily strip srcBox alias from dstBox in DB so preflight sees targetAlreadyHadSourceAlias = false.
    await setHostedMailboxAliasesRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: dstBox.id,
      aliases: [],
      operatorManaged: false,
    });
    const rejectingRuntime = {
      execute: async (name: string, input: unknown, opts: unknown) => {
        if (name === 'mail.hosted_mailbox.transfer') {
          throw new Error('SIMULATED_TRANSFER_COMMIT_FAILURE');
        }
        return api.execute(name, input, opts as never);
      },
      query: api.query.bind(api),
    } as unknown as Runtime;
    await expect(
      transferHostedMailboxRpc(
        { ...localRpcDeps(), runtime: rejectingRuntime, provisioning: stalwartMock },
        orgA,
        asMfa(ownerA),
        {
          sourceMailboxId: srcBox.id,
          targetMailboxId: dstBox.id,
          mode: 'alias_and_suspend',
          suspendSource: true,
          addSourceAsAlias: true,
          operatorManaged: false,
        },
      ),
    ).rejects.toThrow('SIMULATED_TRANSFER_COMMIT_FAILURE');
    expect(stalwartPrincipals.get(srcBox.emailAddress)?.emails).toEqual([srcBox.emailAddress]);
    expect(stalwartPrincipals.get(srcBox.emailAddress)?.disabledPermissions).toEqual([]);
    expect(stalwartPrincipals.get(dstBox.emailAddress)?.emails).toEqual([dstBox.emailAddress]);
    // Re-attach cross-domain alias via transfer so Item 3a exercises cross-domain alias detachment.
    await transferHostedMailboxRpc(localRpcDeps(), orgA, asMfa(adminNonMember), {
      sourceMailboxId: srcBox.id,
      targetMailboxId: dstBox.id,
      mode: 'archive_copy',
      suspendSource: false,
      addSourceAsAlias: true,
      operatorManaged: false,
    });

    // Item 3a: 7-day domain claim release requires CONCLUSIVE ownership loss (both MX and DKIM failing for 7 days
    // from ownership_lost_since), excluding DMARC/SPF hygiene issues and resolver outages, warns owners/admins,
    // holds claim in 'failing' until durable revocation completes, detaches cross-domain alias, deletes principals,
    // and ONLY then transitions domain1 -> 'pending' so Org B can verify it.
    const dom1DkimRec = domain1.records.find((r) => r.purpose === 'dkim')!;
    const ageDomain1 = async (opts: { failingDays?: number; ownershipDays?: number }) => {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('ALTER TABLE ludy_mail.hosted_domain DISABLE TRIGGER b_hosted_domain_guard');
        await c.query(
          `UPDATE ludy_mail.hosted_domain
           SET failing_since = COALESCE($2::timestamptz, failing_since),
               ownership_lost_since = $3::timestamptz,
               next_check_at = now() - interval '2 minutes',
               checked_at = now() - interval '2 hours'
           WHERE id = $1`,
          [
            domain1.id,
            opts.failingDays !== undefined ? new Date(Date.now() - opts.failingDays * 86_400_000) : null,
            opts.ownershipDays !== undefined ? new Date(Date.now() - opts.ownershipDays * 86_400_000) : null,
          ],
        );
        await c.query('ALTER TABLE ludy_mail.hosted_domain ENABLE ALWAYS TRIGGER b_hosted_domain_guard');
        await c.query('COMMIT');
      } finally {
        await c.end();
      }
    };

    // Case 1: DMARC-only failure (MX + DKIM still valid) aged 8 days must NEVER start a destructive release.
    localZone.txt.delete(`_dmarc.${domain1.domain}`);
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    await ageDomain1({ failingDays: 8 });
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1AfterDmarcOnly = await adminQuery<{
      status: string;
      ownership_lost_since: Date | null;
      claim_release_started_at: Date | null;
    }>(
      'SELECT status, ownership_lost_since, claim_release_started_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1AfterDmarcOnly[0]?.status).toBe('failing');
    expect(dom1AfterDmarcOnly[0]?.ownership_lost_since).toBeNull();
    expect(dom1AfterDmarcOnly[0]?.claim_release_started_at).toBeNull();

    // Case 2: Resolver outage (unavailable = true) after 8 days of failing followed by ONE conclusive ownership
    // failure (both MX and DKIM broken) starts the 7-day ownership_lost_since clock from NOW (no immediate delete)
    // and notifies org owners/admins.
    localZone.unavailable = true;
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1AfterUnavailable = await adminQuery<{ status: string; claim_release_started_at: Date | null }>(
      'SELECT status, claim_release_started_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1AfterUnavailable[0]?.status).toBe('failing');
    expect(dom1AfterUnavailable[0]?.claim_release_started_at).toBeNull();

    localZone.unavailable = false;
    localZone.mx.set(domain1.domain, []);
    localZone.txt.delete(dom1DkimRec.name.toLowerCase());
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1FirstOwnershipLoss = await adminQuery<{
      status: string;
      ownership_lost_since: Date | null;
      claim_release_started_at: Date | null;
    }>(
      'SELECT status, ownership_lost_since, claim_release_started_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1FirstOwnershipLoss[0]?.status).toBe('failing');
    expect(dom1FirstOwnershipLoss[0]?.ownership_lost_since).not.toBeNull();
    expect(dom1FirstOwnershipLoss[0]?.claim_release_started_at).toBeNull();
    const ownershipNotices = await adminQuery<{ user_id: string; kind: string }>(
      `SELECT user_id, kind FROM ludy_kernel.notification
       WHERE org_id = $1 AND kind = 'mail.hosted_domain_ownership_failing' AND subject_id = $2`,
      [orgA, domain1.id],
    );
    expect(ownershipNotices.map((n) => n.user_id).sort()).toEqual([ownerA, adminNonMember].sort());

    // Case 3: Age ownership_lost_since past 7 days -> conclusive failure starts the release hold (deleting_at NULL).
    await ageDomain1({ failingDays: 8, ownershipDays: 8 });
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1StillFailing = await adminQuery<{
      status: string;
      claim_release_started_at: Date | null;
      claim_release_deleting_at: Date | null;
    }>(
      'SELECT status, claim_release_started_at, claim_release_deleting_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1StillFailing[0]?.status).toBe('failing');
    expect(dom1StillFailing[0]?.claim_release_started_at).not.toBeNull();
    expect(dom1StillFailing[0]?.claim_release_deleting_at).toBeNull();

    // If DNS conclusively recovers BEFORE deletion begins (claim_release_deleting_at IS NULL),
    // the domain returns to 'verified', claim_release_started_at & ownership_lost_since clear, and stale job aborts.
    localZone.mx.set(domain1.domain, [{ priority: 10, exchange: 'mx.ludy-hardening.vn' }]);
    localZone.txt.set(dom1DkimRec.name.toLowerCase(), [dom1DkimRec.value]);
    localZone.txt.set(`_dmarc.${domain1.domain}`, [`v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain1.domain}`]);
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1Recovered = await adminQuery<{
      status: string;
      ownership_lost_since: Date | null;
      claim_release_started_at: Date | null;
    }>(
      'SELECT status, ownership_lost_since, claim_release_started_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1Recovered[0]?.status).toBe('verified');
    expect(dom1Recovered[0]?.ownership_lost_since).toBeNull();
    expect(dom1Recovered[0]?.claim_release_started_at).toBeNull();
    const abortedAfterRecovery = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      { kind: 'domain_claim_release', orgId: orgA, hostedDomainId: domain1.id },
    );
    expect(abortedAfterRecovery).toMatchObject({ deletedCount: 0, detachedAliasCount: 0, claimReleased: false });
    expect(localProv.getMailbox(srcBox.emailAddress)).not.toBeNull();

    // Break both MX and DKIM again and age ownership_lost_since past 7 days to start a real deletion.
    localZone.mx.set(domain1.domain, []);
    localZone.txt.delete(dom1DkimRec.name.toLowerCase());
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    await ageDomain1({ failingDays: 8, ownershipDays: 8 });
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });

    // Partial-delete failure: deletes the first mailbox then fails with UNREACHABLE on the second.
    // Because begin_claim_release persisted claim_release_deleting_at before the first delete,
    // a subsequent DNS recovery MUST be refused so the partial deletion always finishes cleanly.
    let deleteAttempts = 0;
    const partialFailAdapter: MailboxProvisioningAdapter = {
      provider: 'sandbox',
      provisionDomain: (i) => localProv.provisionDomain(i),
      createMailbox: (i) => localProv.createMailbox(i),
      addAlias: (i) => localProv.addAlias(i),
      removeAlias: (i) => localProv.removeAlias(i),
      suspendMailbox: (i) => localProv.suspendMailbox(i),
      resumeMailbox: (i) => localProv.resumeMailbox(i),
      rotatePassword: (i) => localProv.rotatePassword(i),
      transferMailbox: (i) => localProv.transferMailbox(i),
      rollbackTransfer: (i) => localProv.rollbackTransfer(i),
      deleteMailbox: async (i) => {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          return localProv.deleteMailbox(i);
        }
        throw new ProvisioningError('UNREACHABLE', 'sandbox', 'Simulated partial Stalwart outage');
      },
    };
    const failingAdapter: MailboxProvisioningAdapter = {
      ...partialFailAdapter,
      deleteMailbox: async () => {
        throw new ProvisioningError('UNREACHABLE', 'sandbox', 'Simulated Stalwart outage');
      },
    };
    await expect(
      runMailHostedRevokeJob(
        { runtime: worker, workerDb, provisioning: partialFailAdapter },
        { kind: 'domain_claim_release', orgId: orgA, hostedDomainId: domain1.id },
      ),
    ).rejects.toMatchObject({ code: 'UNREACHABLE' });

    // DNS recovers mid-deletion -> record_check MUST refuse flip-back and keep status='failing' + claim_release_deleting_at.
    localZone.mx.set(domain1.domain, [{ priority: 10, exchange: 'mx.ludy-hardening.vn' }]);
    localZone.txt.set(dom1DkimRec.name.toLowerCase(), [dom1DkimRec.value]);
    await forceDue(domain1.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const dom1AfterMidDeleteRecovery = await adminQuery<{
      status: string;
      claim_release_deleting_at: Date | null;
    }>(
      'SELECT status, claim_release_deleting_at FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1AfterMidDeleteRecovery[0]?.status).toBe('failing');
    expect(dom1AfterMidDeleteRecovery[0]?.claim_release_deleting_at).not.toBeNull();

    // Even if Mail is switched OFF for Org A while claim release is finishing, domain_claim_release succeeds (runsWhenOff).
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asMfa(ownerA), orgId: orgA });
    const releaseOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      { kind: 'domain_claim_release', orgId: orgA, hostedDomainId: domain1.id },
    );
    expect(releaseOutcome).toMatchObject({
      deletedCount: 2,
      detachedAliasCount: 1,
      claimReleased: true,
    });
    expect(localProv.getMailbox(srcBox.emailAddress)).toBeNull();
    expect(localProv.getMailbox(soloBox.emailAddress)).toBeNull();
    expect(localProv.getMailbox(dstBox.emailAddress)?.aliases).not.toContain(srcBox.emailAddress);

    const dom1Released = await adminQuery<{ status: string }>(
      'SELECT status FROM ludy_mail.hosted_domain WHERE id = $1',
      [domain1.id],
    );
    expect(dom1Released[0]?.status).toBe('pending');
    const dstDbAfterRelease = await adminQuery<{ hosted_aliases: string[] }>(
      'SELECT hosted_aliases FROM ludy_mail.mailbox_account WHERE id = $1',
      [dstBox.id],
    );
    expect(dstDbAfterRelease[0]?.hosted_aliases).not.toContain(srcBox.emailAddress);

    // Org B can now claim & verify hardening-1.example.com cleanly.
    const domain1B = await registerHostedDomainRpc(localRpcDeps(), orgB, asUser(ownerB), {
      domain: domain1.domain,
    });
    const dkimRec1B = domain1B.records.find((r) => r.purpose === 'dkim')!;
    localZone.mx.set(domain1.domain, [{ priority: 10, exchange: 'mx.ludy-hardening.vn' }]);
    localZone.txt.set(dkimRec1B.name.toLowerCase(), [dkimRec1B.value]);
    await forceDue(domain1B.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });
    const listed1B = await listHostedDomainsRpc(localRpcDeps(), orgB, asUser(ownerB));
    expect(listed1B.domains.find((d) => d.id === domain1B.id)?.status).toBe('verified');

    // Item 3c: org offboarding suspends & rotates remaining remotely managed hosted mailboxes ONLY while
    // tenant.status = 'offboarding', records status='suspended' in DB (runsWhenOff) so reopening the org
    // allows normal resume + password reset, and a delayed retry after reopening is a safe no-op.
    const setOrgStatus = async (status: 'active' | 'offboarding') => {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET status = $2 WHERE org_id = $1`, [orgA, status]);
        await c.query('COMMIT');
      } finally {
        await c.end();
      }
    };

    // Active org must be skipped by org_offboard_suspend (safe for delayed retries after reopen).
    const skippedWhileActive = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      { kind: 'org_offboard_suspend', orgId: orgA },
    );
    expect(skippedWhileActive).toMatchObject({ rotatedCount: 0, suspendedCount: 0 });
    expect(localProv.getMailbox(dstBox.emailAddress)?.status).toBe('active');

    // Enter offboarding -> org_offboard_suspend rotates & suspends upstream AND records DB status='suspended' while Mail is OFF.
    await setOrgStatus('offboarding');
    const offboardSuspend = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      { kind: 'org_offboard_suspend', orgId: orgA },
    );
    expect(offboardSuspend).toMatchObject({ rotatedCount: 2, suspendedCount: 2 });
    expect(localProv.getMailbox(dstBox.emailAddress)?.status).toBe('suspended');
    expect(localProv.getMailbox(dstBox.emailAddress)?.passwordRotationCount).toBe(1);
    const dstDbSuspended = await adminQuery<{ status: string }>(
      'SELECT status FROM ludy_mail.mailbox_account WHERE id = $1',
      [dstBox.id],
    );
    expect(dstDbSuspended[0]?.status).toBe('suspended');

    // Reopen org to 'active' and re-enable Mail -> normal resume + password reset work cleanly, and a delayed retry is skipped.
    await setOrgStatus('active');
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: true }, { actor: asMfa(ownerA), orgId: orgA });
    const resumedAfterReopen = await resumeHostedMailboxRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: dstBox.id,
      reason: 'Org reopened from offboarding',
      operatorManaged: false,
    });
    expect(resumedAfterReopen.status).toBe('active');
    await resetHostedMailboxPasswordRpc(localRpcDeps(), orgA, asUser(ownerA), {
      mailboxId: dstBox.id,
      newPassword: 'reopened-org-pass-fixture-1234',
      reason: 'Re-issue after org reopen',
    });
    const retryAfterReopen = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      { kind: 'org_offboard_suspend', orgId: orgA },
    );
    expect(retryAfterReopen).toMatchObject({ rotatedCount: 0, suspendedCount: 0 });
    expect(localProv.getMailbox(dstBox.emailAddress)?.status).toBe('active');

    // Prepare Org A for org_purge (offboarding + aged export >= 30 days).
    const DAY = 86_400_000;
    {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA]);
        await c.query('COMMIT');
        for (const [command, actorType, actorId, daysAgo, detail] of [
          ['kernel.org.offboard', 'user', ownerA, 40, {}],
          ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
        ] as const) {
          await c.query(
            `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
             VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
            [orgA, new Date(Date.now() - daysAgo * DAY), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
          );
        }
      } finally {
        await c.end();
      }
    }

    const noopStore = { delete: async () => undefined } as unknown as BlobStore;
    const failingPurgeRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store: noopStore, mailProvisioning: failingAdapter })],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    await expect(
      purgeOrg(failingPurgeRuntime, 30, { ref: orgA, reason: 'hardening-purge-rollback-test' }),
    ).rejects.toMatchObject({ code: 'ORG_PURGE_MAIL_PROVISIONING_FAILED', status: 503 });

    // Confirm rollback: Org A's hosted_domain and mailbox_account rows are still intact.
    const domainsAfterRollback = await adminQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_mail.hosted_domain WHERE org_id = $1',
      [orgA],
    );
    expect(Number(domainsAfterRollback[0]?.n ?? 0)).toBe(3);

    // Now run org_purge with working adapter -> deletes upstream principal and commits purge cleanly.
    const workingPurgeRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store: noopStore, mailProvisioning: localProv })],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    const purged = await purgeOrg(workingPurgeRuntime, 30, { ref: orgA, reason: 'hardening-purge-test' });
    expect(purged).toMatchObject({
      kind: 'purged',
      orgId: orgA,
      result: { hostedMailboxesRevoked: 2 },
    });
    expect(localProv.getMailbox(dstBox.emailAddress)).toBeNull();
    const domainsAfterPurge = await adminQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM ludy_mail.hosted_domain WHERE org_id = $1',
      [orgA],
    );
    expect(Number(domainsAfterPurge[0]?.n ?? 0)).toBe(0);
  }, 60_000);

  it('prevents revoke marker loss on password reset, idempotency password rollback, and out-of-order offboard suspension (#13632)', async () => {
    const appDb = createDb(appPool);
    const localProv = createSandboxProvisioningAdapter();
    const localZone: FakeDnsZone = { mx: new Map(), txt: new Map(), unavailable: false };
    const localDns = createFakeDns(localZone);
    const localRpcDeps = (adapter: MailboxProvisioningAdapter = localProv) => ({
      runtime: api,
      broker: vault,
      provisioning: adapter,
      dns: localDns,
      defaults: { mxTarget: 'mx.ludy-13632.vn', spfInclude: '_spf.ludy-13632.vn' },
    });

    const addMember = async (
      orgId: string,
      ownerId: string,
      email: string,
      userId: string,
      role: 'admin' | 'member' | 'viewer',
    ) => {
      const { acceptPath } = await api.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email, role },
        { actor: asMfa(ownerId), orgId },
      );
      await api.executeOrgless(
        'kernel.member.invite.accept',
        { token: acceptPath.split('#')[1] },
        { actor: asUser(userId) },
      );
    };

    const owner = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'owner',
      email: 'owner@hosted-13632.test',
      name: 'Owner 13632',
    });
    const soloMember = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'solo-member',
      email: 'solo@hosted-13632.test',
      name: 'Solo Member',
    });
    const member1 = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'member-1',
      email: 'member1@hosted-13632.test',
      name: 'Member One',
    });
    const member2 = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'member-2',
      email: 'member2@hosted-13632.test',
      name: 'Member Two',
    });
    const member3 = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'member-3',
      email: 'member3@hosted-13632.test',
      name: 'Member Three',
    });
    const member4 = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'member-4',
      email: 'member4@hosted-13632.test',
      name: 'Member Four',
    });

    const { orgId } = await createOrg(api, asUser(owner), 'Hardening 13632 Org');
    await addMember(orgId, owner, 'solo@hosted-13632.test', soloMember, 'member');
    await addMember(orgId, owner, 'member1@hosted-13632.test', member1, 'member');
    await addMember(orgId, owner, 'member2@hosted-13632.test', member2, 'member');
    await addMember(orgId, owner, 'member3@hosted-13632.test', member3, 'member');
    await addMember(orgId, owner, 'member4@hosted-13632.test', member4, 'member');

    const dom = await registerHostedDomainRpc(localRpcDeps(), orgId, asUser(owner), {
      domain: 'p1-fixes-13632.example.com',
    });
    const dkimRec = dom.records.find((r) => r.purpose === 'dkim')!;
    localZone.mx.set(dom.domain, [{ priority: 10, exchange: 'mx.ludy-13632.vn' }]);
    localZone.txt.set(dom.domain, ['v=spf1 include:_spf.ludy-13632.vn ~all']);
    localZone.txt.set(dkimRec.name.toLowerCase(), [dkimRec.value]);
    localZone.txt.set(`_dmarc.${dom.domain}`, [`v=DMARC1; p=quarantine; rua=mailto:dmarc@${dom.domain}`]);
    await forceDue(dom.id);
    await runMailDomainChecks({ runtime: worker, workerDb, dns: localDns });

    // P1 #1: Admin password reset after last member was removed from org (cascade-deleted mailbox_member)
    // but before mail.mailbox.revoke_for_member runs MUST preserve hosted_revoke_requested_user_ids and
    // hosted_revoke_requested_at so revoke_for_member still auto-suspends the zero-member mailbox.
    const soloResetBox = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'solo-reset',
      displayName: 'Solo Reset',
      assignUserId: soloMember,
      memberRole: 'manager',
    });
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: soloResetBox.id, userId: owner },
      { actor: asUser(owner), orgId },
    );
    await api.execute('kernel.member.remove', { userId: soloMember }, { actor: asMfa(owner), orgId });

    const beforeAdminReset = await adminQuery<{
      hosted_revoke_requested_at: Date | null;
      hosted_revoke_requested_user_ids: string[];
    }>(
      'SELECT hosted_revoke_requested_at, hosted_revoke_requested_user_ids FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloResetBox.id],
    );
    expect(beforeAdminReset[0]?.hosted_revoke_requested_at).not.toBeNull();
    expect(beforeAdminReset[0]?.hosted_revoke_requested_user_ids).toEqual([soloMember]);

    await resetHostedMailboxPasswordRpc(localRpcDeps(), orgId, asUser(owner), {
      mailboxId: soloResetBox.id,
      newPassword: 'admin-reset-before-revoke-1234',
      reason: 'Admin reset before revoke_for_member',
    });

    const afterAdminReset = await adminQuery<{
      status: string;
      hosted_revoke_requested_at: Date | null;
      hosted_revoke_requested_user_ids: string[];
    }>(
      'SELECT status, hosted_revoke_requested_at, hosted_revoke_requested_user_ids FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloResetBox.id],
    );
    expect(afterAdminReset[0]?.hosted_revoke_requested_at).not.toBeNull();
    expect(afterAdminReset[0]?.hosted_revoke_requested_user_ids).toEqual([soloMember]);

    const soloRevokeRes = await worker.execute<{ hostedRevokeCount?: number; hostedSuspendedCount?: number }>(
      'mail.mailbox.revoke_for_member',
      { userId: soloMember },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );
    expect(soloRevokeRes).toMatchObject({ hostedRevokeCount: 1, hostedSuspendedCount: 1 });
    const afterSoloRevoke = await adminQuery<{
      status: string;
      hosted_revoke_requested_at: Date | null;
      hosted_revoke_requested_user_ids: string[];
    }>(
      'SELECT status, hosted_revoke_requested_at, hosted_revoke_requested_user_ids FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloResetBox.id],
    );
    expect(afterSoloRevoke[0]?.status).toBe('suspended');
    expect(afterSoloRevoke[0]?.hosted_revoke_requested_at).not.toBeNull();
    expect(afterSoloRevoke[0]?.hosted_revoke_requested_user_ids).toEqual([]);

    // P1 #1b: Even AFTER revoke_for_member drained hosted_revoke_requested_user_ids and set status='suspended',
    // an admin password reset before runMailHostedRevokeJob runs MUST keep hosted_revoke_requested_at non-null
    // because record_password_reset never suspends Stalwart.
    await resetHostedMailboxPasswordRpc(localRpcDeps(), orgId, asUser(owner), {
      mailboxId: soloResetBox.id,
      newPassword: 'admin-reset-after-revoke-5678',
      reason: 'Admin reset while worker suspension still pending',
    });
    const afterPostRevokeReset = await adminQuery<{
      status: string;
      hosted_revoke_requested_at: Date | null;
    }>(
      'SELECT status, hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloResetBox.id],
    );
    expect(afterPostRevokeReset[0]?.status).toBe('suspended');
    expect(afterPostRevokeReset[0]?.hosted_revoke_requested_at).not.toBeNull();

    const soloWorkerOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId,
        userId: soloMember,
        mailboxIds: [soloResetBox.id],
        suspendMailboxIds: [soloResetBox.id],
      },
    );
    expect(soloWorkerOutcome).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(soloResetBox.emailAddress)?.status).toBe('suspended');
    const soloClearedAfterWorker = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [soloResetBox.id],
    );
    expect(soloClearedAfterWorker[0]?.hosted_revoke_requested_at).toBeNull();

    // P1 #2: Idempotency replay on resetHostedMailboxPasswordRpc MUST NOT call upstream rotatePassword
    // or roll back a newer password B to an older password A, and MUST reject cross-mailbox key reuse
    // before touching upstream, with zero plaintext password persistence.
    const idemBox1 = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'idem-one',
      displayName: 'Idem One',
      memberRole: 'manager',
    });
    const idemBox2 = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'idem-two',
      displayName: 'Idem Two',
      memberRole: 'manager',
    });

    const recordedRotations: Array<{ address: string; newPassword: string }> = [];
    const currentPasswordByAddr = new Map<string, string>();
    let failNextRotation = false;
    const trackingAdapter: MailboxProvisioningAdapter = {
      provider: 'sandbox',
      provisionDomain: (i) => localProv.provisionDomain(i),
      createMailbox: (i) => localProv.createMailbox(i),
      addAlias: (i) => localProv.addAlias(i),
      removeAlias: (i) => localProv.removeAlias(i),
      suspendMailbox: (i) => localProv.suspendMailbox(i),
      resumeMailbox: (i) => localProv.resumeMailbox(i),
      transferMailbox: (i) => localProv.transferMailbox(i),
      rollbackTransfer: (i) => localProv.rollbackTransfer(i),
      deleteMailbox: (i) => localProv.deleteMailbox(i),
      rotatePassword: async (i) => {
        if (failNextRotation) {
          failNextRotation = false;
          throw new ProvisioningError('UNREACHABLE', 'sandbox', 'Simulated Stalwart timeout');
        }
        recordedRotations.push({ address: i.address, newPassword: i.newPassword });
        currentPasswordByAddr.set(i.address, i.newPassword);
        return localProv.rotatePassword(i);
      },
    };

    const passwordA = 'idem-password-alpha-fixture-1111';
    const passwordB = 'idem-password-bravo-fixture-2222';
    const passwordC = 'idem-password-charlie-fixture-3333';

    const resA = await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox1.id,
      newPassword: passwordA,
      reason: 'Initial rotation A',
      idempotencyKey: 'reset-key-a-13632',
    });
    const resB = await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox1.id,
      newPassword: passwordB,
      reason: 'Later rotation B',
      idempotencyKey: 'reset-key-b-13632',
    });
    expect(recordedRotations).toHaveLength(2);
    expect(currentPasswordByAddr.get(idemBox1.emailAddress)).toBe(passwordB);
    expect(resB.mailboxId).toBe(idemBox1.id);

    // Replay Request A (even with an uppercase UUID) after Request B succeeded: must return cached resA
    // with ZERO upstream rotatePassword call.
    const replayA = await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox1.id.toUpperCase(),
      newPassword: passwordA,
      reason: 'Delayed replay of A',
      idempotencyKey: 'reset-key-a-13632',
    });
    expect(replayA).toEqual(resA);
    expect(recordedRotations).toHaveLength(2);
    expect(currentPasswordByAddr.get(idemBox1.emailAddress)).toBe(passwordB);

    // Uppercase UUID on a brand-new keyed reset succeeds and replays cleanly (no false IDEMPOTENCY_MISMATCH).
    const upperRes = await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox2.id.toUpperCase(),
      newPassword: 'uppercase-uuid-password-9999',
      idempotencyKey: 'reset-key-upper-13632',
    });
    expect(upperRes.mailboxId).toBe(idemBox2.id);
    const upperReplay = await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox2.id,
      newPassword: 'uppercase-uuid-password-9999',
      idempotencyKey: 'reset-key-upper-13632',
    });
    expect(upperReplay).toEqual(upperRes);
    expect(recordedRotations).toHaveLength(3);

    // Reusing reset-key-a-13632 on a different mailbox must fail 422 IDEMPOTENCY_MISMATCH before rotatePassword.
    await expect(
      resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
        mailboxId: idemBox2.id,
        newPassword: 'should-never-reach-upstream-4444',
        idempotencyKey: 'reset-key-a-13632',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH', status: 422 });
    expect(recordedRotations).toHaveLength(3);

    // An ambiguous upstream failure leaves the claimed key burned (409 RETRY) so a delayed retry after a
    // newer rotation C can never roll back C.
    failNextRotation = true;
    await expect(
      resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
        mailboxId: idemBox1.id,
        newPassword: 'ambiguous-timeout-pass-5555',
        idempotencyKey: 'reset-key-timeout-13632',
      }),
    ).rejects.toMatchObject({ code: 'MAIL_PROVISIONING_UNREACHABLE', status: 503 });

    await resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
      mailboxId: idemBox1.id,
      newPassword: passwordC,
      idempotencyKey: 'reset-key-c-13632',
    });
    expect(currentPasswordByAddr.get(idemBox1.emailAddress)).toBe(passwordC);

    await expect(
      resetHostedMailboxPasswordRpc(localRpcDeps(trackingAdapter), orgId, asUser(owner), {
        mailboxId: idemBox1.id,
        newPassword: 'ambiguous-timeout-pass-5555',
        idempotencyKey: 'reset-key-timeout-13632',
      }),
    ).rejects.toMatchObject({ code: 'RETRY', status: 409 });
    expect(currentPasswordByAddr.get(idemBox1.emailAddress)).toBe(passwordC);
    expect(recordedRotations).toHaveLength(4);

    // Zero plaintext password leakage in idempotency_key, audit_event, or outbox_event.
    for (const secret of [passwordA, passwordB, passwordC, 'ambiguous-timeout-pass-5555']) {
      const leaked = await adminQuery<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND coalesce(response::text, '') LIKE $2)
           + (SELECT count(*) FROM ludy_kernel.audit_event WHERE org_id = $1 AND coalesce(detail::text, '') LIKE $2)
           + (SELECT count(*) FROM ludy_kernel.outbox_event WHERE org_id = $1 AND coalesce(payload::text, '') LIKE $2)
         )::text AS n`,
        [orgId, `%${secret}%`],
      );
      expect(Number(leaked[0]?.n ?? 0)).toBe(0);
    }

    // P1 #3a: Out-of-order offboard worker job 1 (whose stale suspendMailboxIds is empty) runs after
    // member 2 already left (leaving 0 members and fresh.status === 'suspended'): job 1 MUST still call
    // adapter.suspendMailbox before acking hosted_revoke_requested_at.
    const raceBox = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'race-box',
      displayName: 'Race Box',
      assignUserId: member1,
      memberRole: 'manager',
    });
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: raceBox.id, userId: member2, role: 'sender' },
      { actor: asUser(owner), orgId },
    );
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: raceBox.id, userId: owner },
      { actor: asUser(owner), orgId },
    );

    // Member 1 leaves -> DB stays active, Job 1 has suspendMailboxIds: [].
    await api.execute('kernel.member.remove', { userId: member1 }, { actor: asMfa(owner), orgId });
    const rev1 = await worker.execute<{ hostedRevokeCount?: number; hostedSuspendedCount?: number }>(
      'mail.mailbox.revoke_for_member',
      { userId: member1 },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );
    expect(rev1).toMatchObject({ hostedRevokeCount: 1, hostedSuspendedCount: 0 });

    // Member 2 (last member) leaves before Job 1 runs -> DB becomes suspended, Job 2 has suspendMailboxIds: [raceBox.id].
    await api.execute('kernel.member.remove', { userId: member2 }, { actor: asMfa(owner), orgId });
    const rev2 = await worker.execute<{ hostedRevokeCount?: number; hostedSuspendedCount?: number }>(
      'mail.mailbox.revoke_for_member',
      { userId: member2 },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );
    expect(rev2).toMatchObject({ hostedRevokeCount: 1, hostedSuspendedCount: 1 });

    // If upstream suspendMailbox fails, Job 1 MUST NOT ack hosted_revoke_requested_at.
    const failSuspendAdapter: MailboxProvisioningAdapter = {
      ...trackingAdapter,
      rotatePassword: (i) => localProv.rotatePassword(i),
      suspendMailbox: async () => {
        throw new ProvisioningError('UNREACHABLE', 'sandbox', 'Simulated suspend outage');
      },
    };
    await expect(
      runMailHostedRevokeJob(
        { runtime: worker, workerDb, provisioning: failSuspendAdapter },
        {
          kind: 'member_offboard',
          orgId,
          userId: member1,
          mailboxIds: [raceBox.id],
          suspendMailboxIds: [],
        },
      ),
    ).rejects.toMatchObject({ code: 'UNREACHABLE' });
    const stillPendingAfterSuspendFail = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [raceBox.id],
    );
    expect(stillPendingAfterSuspendFail[0]?.hosted_revoke_requested_at).not.toBeNull();
    expect(localProv.getMailbox(raceBox.emailAddress)?.status).toBe('active');

    // Now run Job 1 (with empty suspendMailboxIds: []) against working adapter -> must suspend upstream & clear marker.
    const job1Outcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId,
        userId: member1,
        mailboxIds: [raceBox.id],
        suspendMailboxIds: [],
      },
    );
    expect(job1Outcome).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(raceBox.emailAddress)?.status).toBe('suspended');
    const clearedAfterJob1 = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [raceBox.id],
    );
    expect(clearedAfterJob1[0]?.hosted_revoke_requested_at).toBeNull();

    // Job 2 runs afterward and sees clean already-suspended state.
    const job2Outcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId,
        userId: member2,
        mailboxIds: [raceBox.id],
        suspendMailboxIds: [raceBox.id],
      },
    );
    expect(job2Outcome).toMatchObject({ rotatedCount: 0, suspendedCount: 0 });
    expect(localProv.getMailbox(raceBox.emailAddress)?.status).toBe('suspended');

    // P1 #3b: Concurrent last-member departure mid-rotation (while Job 1 already read fresh.status === 'active')
    // MUST NOT let Job 1's ack_revoke (without suspendMailboxIds) clear hosted_revoke_requested_at.
    const midFlightBox = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'mid-flight',
      displayName: 'Mid Flight',
      assignUserId: member3,
      memberRole: 'manager',
    });
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: midFlightBox.id, userId: member4, role: 'sender' },
      { actor: asUser(owner), orgId },
    );
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: midFlightBox.id, userId: owner },
      { actor: asUser(owner), orgId },
    );
    await api.execute('kernel.member.remove', { userId: member3 }, { actor: asMfa(owner), orgId });
    await worker.execute(
      'mail.mailbox.revoke_for_member',
      { userId: member3 },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );

    let triggeredMidFlightDeparture = false;
    const midFlightAdapter: MailboxProvisioningAdapter = {
      ...trackingAdapter,
      suspendMailbox: (i) => localProv.suspendMailbox(i),
      rotatePassword: async (i) => {
        const rotated = await localProv.rotatePassword(i);
        if (!triggeredMidFlightDeparture && i.address === midFlightBox.emailAddress) {
          triggeredMidFlightDeparture = true;
          await api.execute('kernel.member.remove', { userId: member4 }, { actor: asMfa(owner), orgId });
          await worker.execute(
            'mail.mailbox.revoke_for_member',
            { userId: member4 },
            { actor: { type: 'system', component: 'mail.revoke' }, orgId },
          );
        }
        return rotated;
      },
    };

    const midFlightJob1 = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: midFlightAdapter },
      {
        kind: 'member_offboard',
        orgId,
        userId: member3,
        mailboxIds: [midFlightBox.id],
        suspendMailboxIds: [],
      },
    );
    // Because member_offboard re-reads status immediately before suspending, it catches the mid-flight
    // last-member departure right after rotatePassword and suspends Stalwart immediately.
    expect(midFlightJob1).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(midFlightBox.emailAddress)?.status).toBe('suspended');

    // Also verify ack_revoke's suspensionSatisfied guard directly: an ack without upstreamSuspendedMailboxIds
    // or suspendMailboxIds MUST refuse to clear hosted_revoke_requested_at on a suspended mailbox.
    await worker.execute(
      'mail.mailbox.revoke_for_member',
      { userId: member4 },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );
    await adminQuery(
      `UPDATE ludy_mail.mailbox_account
       SET hosted_revoke_requested_at = now()
       WHERE org_id = $1 AND id = $2`,
      [orgId, midFlightBox.id],
    );
    const blockedAck = await worker.execute<{ acknowledgedCount: number; notifiedCount: number }>(
      'mail.hosted_mailbox.ack_revoke',
      {
        mailboxIds: [midFlightBox.id],
        rotatedAt: new Date(Date.now() + 60_000).toISOString(),
        notifyManagers: false,
      },
      { actor: { type: 'system', component: 'mail.hosted_revoke' }, orgId },
    );
    expect(blockedAck.acknowledgedCount).toBe(0);
    const midFlightStillMarked = await adminQuery<{ status: string; hosted_revoke_requested_at: Date | null }>(
      'SELECT status, hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [midFlightBox.id],
    );
    expect(midFlightStillMarked[0]?.status).toBe('suspended');
    expect(midFlightStillMarked[0]?.hosted_revoke_requested_at).not.toBeNull();

    // Job 2 runs next, suspends upstream, passes upstreamSuspendedMailboxIds, and clears hosted_revoke_requested_at.
    const midFlightJob2 = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: localProv },
      {
        kind: 'member_offboard',
        orgId,
        userId: member4,
        mailboxIds: [midFlightBox.id],
        suspendMailboxIds: [midFlightBox.id],
      },
    );
    expect(midFlightJob2).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(midFlightBox.emailAddress)?.status).toBe('suspended');
    const midFlightCleared = await adminQuery<{ hosted_revoke_requested_at: Date | null }>(
      'SELECT hosted_revoke_requested_at FROM ludy_mail.mailbox_account WHERE id = $1',
      [midFlightBox.id],
    );
    expect(midFlightCleared[0]?.hosted_revoke_requested_at).toBeNull();

    // P1 #3c: Concurrent admin resumeHostedMailboxRpc racing between adapter.suspendMailbox and ack_revoke
    // inside member_offboard MUST keep DB status === 'active' (ack_revoke uses upstreamSuspendedMailboxIds,
    // never suspendMailboxIds, so member_offboard cannot clobber a newer admin resume).
    const resumeRaceMember = await upsertIdentity(appDb, {
      issuer: 'hosted-13632',
      subject: 'resume-race-member',
      email: 'resume-race@hosted-13632.test',
      name: 'Resume Race Member',
    });
    await addMember(orgId, owner, 'resume-race@hosted-13632.test', resumeRaceMember, 'member');
    const resumeRaceBox = await createHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
      hostedDomainId: dom.id,
      localPart: 'resume-race',
      displayName: 'Resume Race',
      assignUserId: resumeRaceMember,
      memberRole: 'manager',
    });
    await api.execute(
      'mail.mailbox.member_remove',
      { mailboxId: resumeRaceBox.id, userId: owner },
      { actor: asUser(owner), orgId },
    );
    await api.execute('kernel.member.remove', { userId: resumeRaceMember }, { actor: asMfa(owner), orgId });
    await worker.execute(
      'mail.mailbox.revoke_for_member',
      { userId: resumeRaceMember },
      { actor: { type: 'system', component: 'mail.revoke' }, orgId },
    );

    let resumedMidFlight = false;
    const resumeRaceAdapter: MailboxProvisioningAdapter = {
      ...trackingAdapter,
      rotatePassword: (i) => localProv.rotatePassword(i),
      suspendMailbox: async (i) => {
        const res = await localProv.suspendMailbox(i);
        if (!resumedMidFlight && i.address === resumeRaceBox.emailAddress) {
          resumedMidFlight = true;
          await resumeHostedMailboxRpc(localRpcDeps(), orgId, asUser(owner), {
            mailboxId: resumeRaceBox.id,
            reason: 'Admin resumed right after upstream suspend',
            operatorManaged: false,
          });
        }
        return res;
      },
    };
    const resumeRaceOutcome = await runMailHostedRevokeJob(
      { runtime: worker, workerDb, provisioning: resumeRaceAdapter },
      {
        kind: 'member_offboard',
        orgId,
        userId: resumeRaceMember,
        mailboxIds: [resumeRaceBox.id],
        suspendMailboxIds: [resumeRaceBox.id],
      },
    );
    expect(resumeRaceOutcome).toMatchObject({ rotatedCount: 1, suspendedCount: 1 });
    expect(localProv.getMailbox(resumeRaceBox.emailAddress)?.status).toBe('active');
    const resumeRaceDb = await adminQuery<{ status: string }>(
      'SELECT status FROM ludy_mail.mailbox_account WHERE id = $1',
      [resumeRaceBox.id],
    );
    expect(resumeRaceDb[0]?.status).toBe('active');
  }, 60_000);
});
