// SPDX-License-Identifier: AGPL-3.0-only
// Who can reach crm.mcp.whatsapp_template_status, and what it gives back (#9795; ADR-0051 decision 10):
// - a company grant of an owner or admin reads only its own org's monthly WhatsApp template VND cap, spend, remaining balance
//   (decimal strings), send counts, per-phone monthly max, and enabled fixed notice types with decimal-string unit costs;
// - a member-bound grant of the SAME owner (and a plain member's company grant), a browser session (owner or member),
//   a grant lacking `ludy.read`, and a cross-org grant are all refused;
// - exact output keys only, never returning template preview text, Meta template names, channel tokens, customer names, or phone numbers.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX, type McpWhatsAppTemplateStatus } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_TOKEN = 'whatsapp-cloud-canary-token-9795';
const CANARY_PREVIEW = 'CANARY-WA-TEMPLATE-PREVIEW-9795';
const CANARY_PHONE = '0900000003';
const CANARY_NAME = 'Canary Buyer WhatsApp 9795';
const DECIMAL_2 = /^\d+\.\d{2}$/;
const EXPECTED_KEYS = [
  'channelActive',
  'configured',
  'enabled',
  'enabledNoticeTypes',
  'failedCount',
  'monthKey',
  'monthlyCapVnd',
  'noticeCostsVnd',
  'perPhoneMonthlyMax',
  'queuedCount',
  'remainingVnd',
  'sentCount',
  'spentVnd',
  'transportMode',
  'unknownCount',
].sort();

suite('who reaches crm.mcp.whatsapp_template_status, and what it gives back (#9795)', () => {
  const dbName = `ludy_test_mcp_wa_tmpl_status_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });
  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function setupOrg(label: string, capVnd: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-owner-${randomUUID().slice(0, 8)}@wa-status.test`, name: null })) as string;
    const admin = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-admin-${randomUUID().slice(0, 8)}@wa-status.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-member-${randomUUID().slice(0, 8)}@wa-status.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, admin, member]);

    const sealed = vault.seal(CANARY_TOKEN, { orgId, provider: 'whatsapp', externalAccountId: `wa-${label}` });
    const connId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'whatsapp', $3, $4, 'active', $5)`,
      [orgId, connId, `wa-${label}`, `WhatsApp ${CANARY_NAME}`, owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope)
       VALUES ($1, $2, $3, $4)`,
      [orgId, connId, sealed.keyId, sealed.envelope],
    );

    const partyId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone) VALUES ($1, $2, 'person', $3, $4)`, [orgId, partyId, CANARY_NAME, CANARY_PHONE]);

    await rt.execute(
      'crm.whatsapp.config_set',
      { enabled: true, channelConnectionId: connId, monthlyCapVnd: capVnd, defaultUnitCostVnd: '350' },
      { actor: asUser(owner, true), orgId },
    );
    const tmplName = `ludy_wa_order_${label.toLowerCase()}`;
    await rt.execute(
      'crm.whatsapp.template_set',
      {
        noticeType: 'order_confirmation',
        enabled: true,
        templateName: tmplName,
        languageCode: 'vi',
        displayName: `Order confirmation ${label}`,
        templatePreview: CANARY_PREVIEW,
        paramMap: { '1': 'order_number' },
        unitCostVnd: '400',
      },
      { actor: asUser(owner, true), orgId },
    );

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
      );
      return grantId;
    };
    const actor = (who: string, grantId: string, scopes: string[], kind?: 'company' | 'member'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, ...(kind ? { kind } : {}) },
    });

    return { orgId, owner, admin, member, tmplName, grant, actor };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('allows company grants of owners/admins with exact keys and decimal money, and refuses member-bound, browser, missing-scope, and cross-org callers', async () => {
    const a = await setupOrg('A', '50000');
    const b = await setupOrg('B', '99999');

    const companyOwnerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    const companyAdminGrant = await a.grant(a.admin, ['ludy.read'], 'company');
    const memberBoundOwnerGrant = await a.grant(a.owner, ['ludy.read'], 'member');
    const memberRoleCompanyGrant = await a.grant(a.member, ['ludy.read'], 'company');

    const res = await rt.query<McpWhatsAppTemplateStatus>(
      'crm.mcp.whatsapp_template_status',
      {},
      { actor: a.actor(a.owner, companyOwnerGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );
    expect(Object.keys(res).sort()).toEqual(EXPECTED_KEYS);
    expect(res).toMatchObject({
      configured: true,
      enabled: true,
      channelActive: true,
      transportMode: 'live',
      monthlyCapVnd: '50000.00',
      spentVnd: '0.00',
      remainingVnd: '50000.00',
      sentCount: 0,
      queuedCount: 0,
      failedCount: 0,
      unknownCount: 0,
      perPhoneMonthlyMax: WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX,
      enabledNoticeTypes: ['order_confirmation'],
      noticeCostsVnd: {
        booking_confirmation: null,
        booking_reminder: null,
        order_confirmation: '400.00',
        payment_receipt: null,
      },
    });
    expect(res.monthKey).toMatch(/^\d{4}-\d{2}$/);
    expect(res.monthlyCapVnd).toMatch(DECIMAL_2);
    expect(res.spentVnd).toMatch(DECIMAL_2);
    expect(res.remainingVnd).toMatch(DECIMAL_2);

    // Company admin grant succeeds too.
    const adminRes = await rt.query<McpWhatsAppTemplateStatus>(
      'crm.mcp.whatsapp_template_status',
      {},
      { actor: a.actor(a.admin, companyAdminGrant, ['ludy.read'], 'company'), orgId: a.orgId },
    );
    expect(adminRes.monthlyCapVnd).toBe('50000.00');

    // Zero leakage of org B cap, tokens, template preview, template names, customer name, or phone.
    const serialized = JSON.stringify(res);
    for (const forbidden of ['99999', CANARY_TOKEN, CANARY_PREVIEW, CANARY_PHONE, CANARY_NAME, a.tmplName, b.tmplName]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }

    // Member-bound grant of the SAME owner is refused (403).
    await expect(
      rt.query('crm.mcp.whatsapp_template_status', {}, { actor: a.actor(a.owner, memberBoundOwnerGrant, ['ludy.read'], 'member'), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Plain member role holding a company grant is refused (401 MCP_GRANT_INVALID by company-grant standing check).
    await expect(
      rt.query('crm.mcp.whatsapp_template_status', {}, { actor: a.actor(a.member, memberRoleCompanyGrant, ['ludy.read'], 'company'), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Browser sessions (owner and member) are refused (403).
    await expect(rt.query('crm.mcp.whatsapp_template_status', {}, { actor: asUser(a.owner, true), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.mcp.whatsapp_template_status', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Actor token lacking ludy.read scope is refused at runtime scope gate (403).
    await expect(
      rt.query('crm.mcp.whatsapp_template_status', {}, { actor: a.actor(a.owner, companyOwnerGrant, ['ludy.engage.write'], 'company'), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org grant is refused (401 MCP_GRANT_INVALID).
    await expect(
      rt.query('crm.mcp.whatsapp_template_status', {}, { actor: a.actor(a.owner, companyOwnerGrant, ['ludy.read'], 'company'), orgId: b.orgId }),
    ).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });
});
