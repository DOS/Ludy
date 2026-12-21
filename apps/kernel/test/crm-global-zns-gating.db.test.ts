// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for global-org CRM Zalo ZNS gating (#11197) on PostgreSQL 17:
// - Public booking page returns znsAvailable: false for global orgs without an active Zalo OA channel,
//   and booking_request_zns ignores znsConsent while still recording the email-first booking cleanly.
// - Global orgs that already have an active Zalo OA channel return znsAvailable: true and record unproven consent.
// - Vietnam orgs keep znsAvailable: true and full Zalo ZNS booking/order flows intact.
// - Dy/Vy MCP ZNS proposal tools and approval execution refuse global orgs without an active Zalo OA
//   with ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG instead of VN-only VND cap setup prompts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BOOKING_ZNS_CONSENT_VERSION,
  isVietnamHoliday,
  zonedDate,
  zonedInstant,
  type EventType,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { bookingRequest, bookingView } from '../src/booking-page.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;

function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();

suite('CRM global mode Zalo ZNS gating (#11197)', () => {
  const dbName = `ludy_test_crm_global_zns_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let app: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPassword = `app_${randomUUID()}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword });

    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = appPassword;
    appPool = createPool({ connectionString: u.toString(), max: 4 });
    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function setupOrg(pack: LocalizationPack, withActiveZaloOa: boolean) {
    const db: Db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${pack}-${randomUUID().slice(0, 8)}@global-zns.test`,
      name: null,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `admin-${pack}-${randomUUID().slice(0, 8)}@global-zns.test`,
      name: null,
    });
    const { orgId } = await createOrg(
      app,
      asUser(owner),
      `${pack.toUpperCase()} Org ${randomUUID().slice(0, 6)}`,
      undefined,
      undefined,
      pack === 'global'
        ? { localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' }
        : { localizationPack: 'vn', countryCode: 'VN', baseCurrency: 'VND' },
    );
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]));
    const slug = (await admin((c) => c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))).rows[0]?.slug as string;

    await app.execute(
      'kernel.calendar.hours.save',
      { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) },
      { actor: asUser(owner), orgId },
    );
    const eventType = await app.execute<EventType>(
      'crm.event_type.create',
      {
        slug: 'intro-call',
        title: 'Intro Call',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'phone',
        locationValue: null,
        hostUserId: owner,
      },
      { actor: asUser(owner), orgId },
    );

    let zaloConnId: string | null = null;
    if (withActiveZaloOa) {
      zaloConnId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
           VALUES ($1, $2, 'zalo_oa', $3, 'Zalo OA Active', 'active', $4)`,
          [orgId, zaloConnId, `oa-${randomUUID().slice(0, 8)}`, owner],
        ),
      );
    }

    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, 'dy-client', 'Dy', 'dy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `oauth-${grantId}`],
      ),
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    return { orgId, slug, owner, adminUser, eventType, zaloConnId, dyActor };
  }

  it('returns znsAvailable=false and skips storing ZNS consent on public bookings for global orgs without Zalo OA', async () => {
    const g = await setupOrg('global', false);
    const day = bookableDay(4);
    const from = at(day, 0);
    const to = at(day, 1440);

    const view = await bookingView(app, g.slug, g.eventType.slug, { from, to });
    expect(view?.znsAvailable).toBe(false);

    // Even a crafted POST carrying znsConsent succeeds as an email-first booking with zero ZNS consent stored.
    const req = await bookingRequest(app, g.slug, g.eventType.slug, {
      startsAt: at(day, 600),
      name: 'Alex Global',
      email: 'alex@global.test',
      phone: '+14155550101',
      timeZone: 'America/New_York',
      znsConsent: true,
      znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION,
    });
    expect(req?.token).toBeTruthy();

    const row = (
      await admin((c) =>
        c.query<{ id: string; zns_consent_at: Date | null; zns_consent_source: string | null }>(
          'SELECT id, zns_consent_at, zns_consent_source FROM ludy_crm.booking WHERE org_id = $1 AND email = $2',
          [g.orgId, 'alex@global.test'],
        ),
      )
    ).rows[0];
    expect(row?.id).toBeTruthy();
    expect(row?.zns_consent_at).toBeNull();
    expect(row?.zns_consent_source).toBeNull();

    // Dy MCP tools refuse ZNS proposals cleanly (no VN setup prompt, no pending proposal created).
    const tools = toolsFor(app, g.dyActor, g.orgId, new DraftBudget(), new McpWriteBudget());
    const bookingZnsTool = tools.find((t) => t.name === 'ludy_booking_zns_remind');
    const orderZnsTool = tools.find((t) => t.name === 'ludy_order_zns_notify');

    await expect(bookingZnsTool?.read({ bookingId: row!.id })).rejects.toMatchObject({
      code: 'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
      status: 409,
    });
    await expect(orderZnsTool?.read({ orderId: randomUUID(), noticeType: 'order_confirmed' })).rejects.toMatchObject({
      code: 'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
      status: 409,
    });

    // Even if a proposal was created directly via the twin command, human approval also refuses for global orgs without Zalo OA.
    const directProposal = await app.execute<{ proposalId: string; status: string }>(
      'crm.booking.zns_remind_approved',
      { payload: { bookingId: row!.id } },
      { actor: g.dyActor, orgId: g.orgId },
    );
    expect(directProposal.status).toBe('pending');
    await expect(
      app.execute('kernel.proposal.approve', { id: directProposal.proposalId, revision: 1 }, { actor: asUser(g.adminUser, true), orgId: g.orgId }),
    ).rejects.toMatchObject({ code: 'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG', status: 409 });
  });

  it('keeps znsAvailable=true and records public page consent for vn orgs and global orgs with an active Zalo OA channel', async () => {
    const day = bookableDay(5);
    const from = at(day, 0);
    const to = at(day, 1440);

    for (const [pack, withZalo] of [
      ['vn', false],
      ['global', true],
    ] as const) {
      const o = await setupOrg(pack, withZalo);
      const view = await bookingView(app, o.slug, o.eventType.slug, { from, to });
      expect(view?.znsAvailable).toBe(true);

      const req = await bookingRequest(app, o.slug, o.eventType.slug, {
        startsAt: at(day, 660),
        name: `Visitor ${pack}`,
        email: `visitor-${pack}@zns.test`,
        phone: '0901234567',
        timeZone: VN,
        znsConsent: true,
        znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION,
      });
      expect(req?.token).toBeTruthy();

      const row = (
        await admin((c) =>
          c.query<{ id: string; zns_consent_at: Date | null; zns_consent_source: string | null }>(
            'SELECT id, zns_consent_at, zns_consent_source FROM ludy_crm.booking WHERE org_id = $1 AND email = $2',
            [o.orgId, `visitor-${pack}@zns.test`],
          ),
        )
      ).rows[0];
      expect(row?.id).toBeTruthy();
      expect(row?.zns_consent_at).not.toBeNull();
      expect(row?.zns_consent_source).toBe('page_unverified');

      // A global org with an active Zalo OA connection (even before setting a monthly VND cap) is not treated as ZNS-unavailable.
      if (pack === 'global') {
        const znsStatus = await app.query<{ configured: boolean; channelActive: boolean }>(
          'crm.mcp.zns_status',
          {},
          { actor: o.dyActor, orgId: o.orgId },
        );
        expect(znsStatus).toMatchObject({ configured: false, channelActive: true });

        const tools = toolsFor(app, o.dyActor, o.orgId, new DraftBudget(), new McpWriteBudget());
        await expect(
          tools.find((t) => t.name === 'ludy_order_zns_notify')?.read({ orderId: randomUUID(), noticeType: 'order_confirmed' }),
        ).rejects.toMatchObject({
          code: 'ORDER_ZNS_CAP_NOT_CONFIGURED',
          status: 409,
        });
        await expect(
          tools.find((t) => t.name === 'ludy_booking_zns_remind')?.read({ bookingId: row!.id }),
        ).resolves.toMatchObject({ status: 'pending' });
      }
    }
  });
});
