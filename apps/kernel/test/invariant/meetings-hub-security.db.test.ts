// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 1 (#13369): self-contained PostgreSQL 17 security invariant suite.
// 1. Strict joinUrl scheme and injection guard across schedule, start_instant, join_by_link, and settle_join_url
//    (zero javascript:, data:, http:, credentialed URLs, ports, BiDi/control chars).
// 2. Strict org tenancy, RLS, and role boundaries (cross-org links refused, viewers refused, non-recorder refused,
//    user actor refused on system command kernel.calendar.event.settle_join_url).
// 3. Zero sensitive leakage in audit_event (never title, joinUrl, externalMeetingId, or tokens) and ludy_app
//    cannot execute ludy_kernel.meeting_platform_credential_get.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MeetingHubScheduleResult } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const SYSTEM = { type: 'system' as const, component: 'invariant.meetings_hub' };

suite('Meetings Hub Slice 1 security invariants (#13369)', () => {
  const dbName = `ludy_inv_mhub_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};

  const asUser = (key: string) => ({ type: 'user' as const, userId: users[key] as string, aal: 'aal1' as const });

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const root = createRawPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const login = (role: 'app' | 'worker', password: string) => {
      const url = new URL(adminUrl);
      url.username = ids.role(role);
      url.password = password;
      return url.toString();
    };
    appPool = createDbPool({ connectionString: login('app', 'test-app-pw'), max: 4 }, ids);
    const workerPool = createDbPool({ connectionString: login('worker', 'test-worker-pw'), max: 4 }, ids);
    pools.push(appPool, workerPool);

    const registry = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    const readAuditKey = randomBytes(32);
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, readAuditKey }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, readAuditKey }).register(registry);

    for (const key of ['ownerA', 'memberA', 'peerA', 'viewerA', 'ownerB']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'inv-mhub',
        subject: key,
        email: `${key}@inv-mhub.test`,
        name: key,
      });
    }
    orgA = (await createOrg(api, asUser('ownerA'), 'Cong Ty Hub Inv A')).orgId;
    orgB = (await createOrg(api, asUser('ownerB'), 'Cong Ty Hub Inv B')).orgId;
    await sqlAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgA, users.memberA, users.peerA, users.viewerA],
    );
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  it('rejects javascript:, data:, http:, credentialed, and BiDi joinUrls across every Meetings Hub write path', async () => {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = new Date(Date.now() + 7_200_000).toISOString();
    const badUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://meet.google.com/abc-defg-hij',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://meet.google.com/abc-\u202edefg-hij',
    ];
    for (const url of badUrls) {
      await expect(
        api.execute(
          'meetings.hub.schedule',
          { title: 'Bad URL', startsAt: start, endsAt: end, timeZone: VN, provider: 'manual', joinUrl: url },
          { actor: asUser('memberA'), orgId: orgA },
        ),
        `schedule ${url}`,
      ).rejects.toThrow();

      await expect(
        api.execute(
          'meetings.hub.start_instant',
          { title: 'Bad Instant', timeZone: VN, provider: 'manual', joinUrl: url },
          { actor: asUser('memberA'), orgId: orgA },
        ),
        `start_instant ${url}`,
      ).rejects.toThrow();

      await expect(
        api.execute(
          'meetings.hub.join_by_link',
          { joinUrl: url },
          { actor: asUser('memberA'), orgId: orgA },
        ),
        `join_by_link ${url}`,
      ).rejects.toThrow();

      await expect(
        worker.execute(
          'kernel.calendar.event.settle_join_url',
          { calendarEventId: randomUUID(), url },
          { actor: SYSTEM, orgId: orgA },
        ),
        `settle_join_url ${url}`,
      ).rejects.toThrow();
    }

    // join_by_link also rejects non-provider https URLs
    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://example.com/not-a-meeting-provider' },
        { actor: asUser('memberA'), orgId: orgA },
      ),
    ).rejects.toThrow();
  });

  it('enforces org tenancy, viewer refusal, recorder ownership, and system-only settlement', async () => {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = new Date(Date.now() + 7_200_000).toISOString();

    // Viewer is refused every Meetings Hub command
    for (const [cmd, input] of [
      ['meetings.hub.schedule', { title: 'Viewer Schedule', startsAt: start, endsAt: end, timeZone: VN }],
      ['meetings.hub.start_instant', { title: 'Viewer Instant', timeZone: VN }],
      ['meetings.hub.join_by_link', { joinUrl: 'https://meet.google.com/abc-defg-hij' }],
    ] as const) {
      const err = await api.execute(cmd, input, { actor: asUser('viewerA'), orgId: orgA }).catch((e: unknown) => e);
      expect(err, cmd).toBeInstanceOf(DomainError);
      expect((err as DomainError).status, cmd).toBe(403);
    }

    // Member A schedules a meeting in Org A
    const created = await api.execute<MeetingHubScheduleResult>(
      'meetings.hub.schedule',
      {
        title: 'Secret Board Review',
        startsAt: start,
        endsAt: end,
        timeZone: VN,
        provider: 'google_meet',
        joinUrl: 'https://meet.google.com/aaa-bbbb-ccc',
        externalMeetingId: 'spaces/secret-ext-id-123',
        autoAttachMinutes: true,
      },
      { actor: asUser('memberA'), orgId: orgA },
    );

    // Org B cannot attach to Org A's calendar event or meeting
    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://meet.google.com/aaa-bbbb-ccc', calendarEventId: created.calendarEvent.id },
        { actor: asUser('ownerB'), orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://meet.google.com/aaa-bbbb-ccc', meetingId: created.meetingId },
        { actor: asUser('ownerB'), orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Peer in the same org (non-reader) cannot discover Member A's attendees-only meeting or calendar event
    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://meet.google.com/aaa-bbbb-ccc', calendarEventId: created.calendarEvent.id },
        { actor: asUser('peerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://meet.google.com/aaa-bbbb-ccc', meetingId: created.meetingId },
        { actor: asUser('peerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Even on an org-visible meeting that Peer A can read, only the recorder may attach a join link (403)
    const orgVisible = await api.execute<MeetingHubScheduleResult>(
      'meetings.hub.schedule',
      {
        title: 'Org Visible Sync',
        startsAt: start,
        endsAt: end,
        timeZone: VN,
        visibility: 'org',
        provider: 'manual',
        autoAttachMinutes: true,
      },
      { actor: asUser('memberA'), orgId: orgA },
    );
    await expect(
      api.execute(
        'meetings.hub.join_by_link',
        { joinUrl: 'https://meet.google.com/ddd-eeee-fff', meetingId: orgVisible.meetingId },
        { actor: asUser('peerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Regular user actor cannot call system-only kernel.calendar.event.settle_join_url
    await expect(
      api.execute(
        'kernel.calendar.event.settle_join_url',
        { calendarEventId: created.calendarEvent.id, url: 'https://meet.google.com/zzz-yyyy-xxx' },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Audit rows never leak meeting title, joinUrl, or externalMeetingId
    const audits = await sqlAdmin<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'meetings.hub.%'`,
      [orgA],
    );
    expect(audits.rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain('Secret Board Review');
    expect(serialized).not.toContain('aaa-bbbb-ccc');
    expect(serialized).not.toContain('secret-ext-id-123');

    // ludy_app login still cannot execute meeting_platform_credential_get
    await expect(
      appPool.query('SELECT * FROM ludy_kernel.meeting_platform_credential_get($1::uuid)', [randomUUID()]),
    ).rejects.toThrow();
  });
});
