// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (#13243): self-contained PostgreSQL 17 security invariant suite.
// 1. Cross-org tenant isolation: org B sees zero calendar items from org A across all layers.
// 2. ADR-0037 owner-only privacy: ludy_notes.todo and ludy_meetings.calendar_agenda rows are visible
//    exclusively to their owning member (never to org owner, admin, or peers in the same org).
// 3. Audited HR peer privacy: hr_events reuses hr.team.leave_calendar.read so peers see approved
//    OOO dates only (zero medical reason / BHXH diagnosis / recruiting candidate PII), while unlinked
//    members and viewers degrade cleanly to unavailable with zero items.
// 4. Social channel_access scope: non-manager members with explicit channel_access assignments see
//    only posts from their assigned social channels, never posts on unassigned channels.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  MODULE_IDS,
  zonedDate,
  type CalendarUnifiedRangeInput,
  type CalendarUnifiedRangeResult,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { socialQueries } from '@ludy/mod-social';
import {
  calendarHolidayOverridesFor,
  calendarLayerProviders,
  readUnifiedCalendarRange,
} from '../../src/calendar-layers.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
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
const SYSTEM = { type: 'system' as const, component: 'invariant.unified_calendar' };
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;
const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('Unified Calendar Slice 1 security invariants (#13243)', () => {
  const dbName = `ludy_inv_ucal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgA = '';
  let orgB = '';
  let orgALegalEntityId = '';
  let runtime: Runtime;
  let worker: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const query = (
    who: string,
    input: CalendarUnifiedRangeInput,
    orgId = orgA,
  ): Promise<CalendarUnifiedRangeResult> => readUnifiedCalendarRange(runtime, input, { actor: asUser(who), orgId });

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
    const appPool = createDbPool({ connectionString: login('app', 'test-app-pw'), max: 4 }, ids);
    const workerPool = createDbPool({ connectionString: login('worker', 'test-worker-pw'), max: 4 }, ids);
    pools.push(appPool, workerPool);

    const allModules = [...MODULE_IDS];
    const fullRegistry = {
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands, ...crmCommands, ...hrCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          calendarLayers: calendarLayerProviders(allModules),
          calendarHolidayOverrides: calendarHolidayOverridesFor(allModules),
        }),
        ...meetingsQueries,
        ...notesQueries,
        ...crmQueries,
        ...hrQueries,
        ...financeQueries,
        ...socialQueries,
      ],
    };
    const readAuditKey = randomBytes(32);
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, readAuditKey }).register(fullRegistry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, readAuditKey })
      .register(fullRegistry)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });

    for (const key of ['owner', 'admin', 'lan', 'nam', 'unlinked', 'viewer', 'orgBUser']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'inv-ucal',
        subject: key,
        email: `${key}@inv-ucal.test`,
        name: key,
      });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong Ty Lich Inv A')).orgId;
    orgB = (await createOrg(runtime, asUser('orgBUser'), 'Cong Ty Lich Inv B')).orgId;
    orgALegalEntityId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgA],
      )
    ).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgA, users.admin, users.lan, users.nam, users.unlinked, users.viewer],
    );
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_social.post_variant WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_social.post WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.channel_access WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_notes.todo WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.candidate WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.job_opening WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event_attendee WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.leave_request WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.payroll_employee WHERE org_id = $1', [orgA]);
    await sqlAdmin('DELETE FROM ludy_hr.department WHERE org_id = $1', [orgA]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  it('enforces cross-org isolation and ADR-0037 owner-only privacy for todos and calendar_agenda', async () => {
    const startMs = Date.now() + 2 * 3_600_000;
    const endMs = startMs + 3_600_000;
    const startDueOn = zonedDate('Asia/Ho_Chi_Minh', startMs);
    const rangeFrom = new Date(startMs - DAY_MS).toISOString();
    const rangeTo = new Date(endMs + DAY_MS).toISOString();

    await sqlAdmin(
      `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, status, due_on, due_at, duration_minutes, time_zone, sort_key)
       VALUES ($1, $2, $3, 'Secret Lan Todo', 'open', $4, $5, 45, 'Asia/Ho_Chi_Minh', '0001')`,
      [orgA, randomUUID(), users.lan, startDueOn, new Date(startMs)],
    );

    const connId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'lan@inv-ucal.test', 'Lan Google', $4, true)`,
      [orgA, connId, users.lan, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
    );
    await worker.execute(
      'meetings.agenda.replace',
      {
        connectionId: connId,
        from: rangeFrom,
        events: [
          {
            id: 'g-secret-1',
            title: 'Lan Private Sync Call',
            startsAt: new Date(startMs).toISOString(),
            endsAt: new Date(endMs).toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/abc-defg-hij',
            invitees: 2,
            allDay: false,
            rsvpStatus: 'tentative',
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA },
    );

    // Owner of the todo & Google connection sees both
    const lanRes = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'my_tasks', 'meetings'],
    });
    expect(lanRes.items.some((i) => i.title === 'Secret Lan Todo' && i.source === 'todo')).toBe(true);
    expect(
      lanRes.items.some(
        (i) => i.title === 'Lan Private Sync Call' && i.source === 'external_agenda' && i.rsvpStatus === 'tentative',
      ),
    ).toBe(true);

    // Owner, admin, and peer (nam) in the same org see ZERO of Lan's private todos or Google agenda rows
    for (const who of ['owner', 'admin', 'nam']) {
      const res = await query(who, {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar', 'my_tasks', 'meetings'],
      });
      expect(res.items.some((i) => i.title.includes('Secret Lan') || i.title.includes('Lan Private')), who).toBe(false);
    }

    // Org B user sees zero Org A items
    const orgBRes = await query(
      'orgBUser',
      {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar', 'my_tasks', 'meetings', 'crm_bookings', 'hr_events', 'social_posts'],
      },
      orgB,
    );
    expect(orgBRes.items).toEqual([]);
  });

  it('enforces HR peer privacy (zero medical reason, zero candidate PII, viewer and unlinked member unavailable)', async () => {
    const today = new Date();
    const ymd = today.toISOString().slice(0, 10);
    const month = ymd.slice(0, 7);
    const rangeFrom = new Date(Date.now() - DAY_MS).toISOString();
    const rangeTo = new Date(Date.now() + 7 * DAY_MS).toISOString();

    const deptId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, created_by)
       VALUES ($1, $2, $3, 'Phong San Pham', 'PROD', $4)`,
      [orgA, deptId, orgALegalEntityId, users.owner],
    );
    const lanEmpId = randomUUID();
    const namEmpId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, user_id, department_id, created_by)
       VALUES
         ($1, $2, $3, 'Nguyen Thi Lan', 'active', $4, $5, $6),
         ($1, $7, $3, 'Tran Van Nam', 'active', $8, $5, $6)`,
      [orgA, lanEmpId, orgALegalEntityId, users.lan, deptId, users.owner, namEmpId, users.nam],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request (org_id, id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'sickness_bhxh', '1.0', 'approved', 'Confidential Medical Diagnosis', $8)`,
      [orgA, randomUUID(), orgALegalEntityId, lanEmpId, deptId, month, ymd, users.lan],
    );

    const ivEvId = randomUUID();
    const openingId = randomUUID();
    const ivStart = new Date(Date.now() + 4 * 3_600_000);
    const ivEnd = new Date(Date.now() + 5 * 3_600_000);
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'active', 'Raw Interview Block', $3)`,
      [orgA, ivEvId, users.owner, ivStart, ivEnd],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, created_by)
       VALUES ($1, $2, $3, 'Backend Engineer', $4)`,
      [orgA, openingId, orgALegalEntityId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, interview_event_id, interview_starts_at, interview_ends_at, created_by)
       VALUES ($1, $2, $3, $4, 'Secret Candidate Name', $5, $6, $7, $8)`,
      [orgA, randomUUID(), orgALegalEntityId, openingId, ivEvId, ivStart, ivEnd, users.owner],
    );

    // Owner sees interview with opening title only (zero candidate PII)
    const ownerRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(ownerRes.items.some((i) => i.source === 'hr_interview' && i.title.includes('Backend Engineer'))).toBe(true);
    expect(JSON.stringify(ownerRes.items)).not.toContain('Secret Candidate Name');

    // Peer (nam) sees OOO date only, zero medical reason, and zero recruiting interviews
    const peerRes = await query('nam', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(peerRes.layerMeta.hr_events.available).toBe(true);
    expect(peerRes.items.some((i) => i.source === 'hr_leave')).toBe(true);
    expect(peerRes.items.some((i) => i.source === 'hr_interview')).toBe(false);
    expect(JSON.stringify(peerRes.items)).not.toContain('Confidential Medical Diagnosis');
    expect(JSON.stringify(peerRes.items)).not.toContain('Secret Candidate Name');

    // Unlinked member degrades gracefully to hr_events.available = false
    const unlinkedRes = await query('unlinked', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar', 'hr_events'],
    });
    expect(unlinkedRes.layerMeta.my_calendar.available).toBe(true);
    expect(unlinkedRes.layerMeta.hr_events.available).toBe(false);
    expect(unlinkedRes.items.some((i) => i.layer === 'hr_events')).toBe(false);

    // Viewer gets hr_events unavailable and zero items
    const viewerRes = await query('viewer', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['hr_events'],
    });
    expect(viewerRes.layerMeta.hr_events.available).toBe(false);
    expect(viewerRes.items).toEqual([]);
  });

  it('enforces per-member social channel_access scope on social_posts layer', async () => {
    const rangeFrom = new Date(Date.now() - DAY_MS).toISOString();
    const rangeTo = new Date(Date.now() + 7 * DAY_MS).toISOString();
    const postTime = new Date(Date.now() + 3 * 3_600_000);

    const chAllowed = randomUUID();
    const chRestricted = randomUUID();
    const hashA = `sha256:${'a'.repeat(64)}`;
    const hashB = `sha256:${'b'.repeat(64)}`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES
         ($1, $2, 'facebook', 'fb-allowed', 'Allowed Page', 'active', $4),
         ($1, $3, 'facebook', 'fb-restricted', 'Restricted Page', 'active', $4)`,
      [orgA, chAllowed, chRestricted, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [orgA, chAllowed, users.lan, users.owner],
    );

    const postId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_social.post (org_id, id, title, body, time_zone, author_user_id)
       VALUES ($1, $2, 'Campaign Post', 'Body', 'Asia/Ho_Chi_Minh', $3)`,
      [orgA, postId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_social.post_variant (org_id, id, post_id, channel_connection_id, provider, status, title, body, content_hash, scheduled_at)
       VALUES
         ($1, $2, $4, $5, 'facebook', 'scheduled', 'Allowed Social Variant', 'Allowed body', $8, $7),
         ($1, $3, $4, $6, 'facebook', 'scheduled', 'Restricted Social Variant', 'Restricted body', $9, $7)`,
      [orgA, randomUUID(), randomUUID(), postId, chAllowed, chRestricted, postTime, hashA, hashB],
    );

    // Scoped member sees ONLY Allowed Social Variant
    const lanRes = await query('lan', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['social_posts'],
    });
    expect(lanRes.items.map((i) => i.title)).toEqual(['Allowed Social Variant']);

    // Owner sees both
    const ownerRes = await query('owner', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['social_posts'],
    });
    expect(ownerRes.items.map((i) => i.title).sort()).toEqual([
      'Allowed Social Variant',
      'Restricted Social Variant',
    ]);
  });

  it('enforces cross-org RLS on calendar_event_attendee, self-only RSVP, and org_purge cleanup (#13257)', async () => {
    const startMs = Date.now() + 2 * 3_600_000;
    const endMs = startMs + 3_600_000;
    const rangeFrom = new Date(startMs - DAY_MS).toISOString();
    const rangeTo = new Date(endMs + DAY_MS).toISOString();

    const created = await runtime.execute<{ id: string }>(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Org A Private Event',
        kind: 'manual',
        attendeeUserIds: [users.lan],
      },
      { actor: asUser('owner'), orgId: orgA },
    );

    // Org B cannot see Org A's event or RSVP to it
    const orgBRes = await query(
      'orgBUser',
      { from: rangeFrom, to: rangeTo, timeZone: 'Asia/Ho_Chi_Minh', layers: ['my_calendar'] },
      orgB,
    );
    expect(orgBRes.items).toEqual([]);
    await expect(
      runtime.execute(
        'kernel.calendar.event.rsvp',
        { eventId: created.id, rsvpStatus: 'accepted' },
        { actor: asUser('orgBUser'), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });

    // Uninvited peer (nam) cannot RSVP; viewer gets 403; invited member (lan) updates only her own row
    await expect(
      runtime.execute(
        'kernel.calendar.event.rsvp',
        { eventId: created.id, rsvpStatus: 'accepted' },
        { actor: asUser('nam'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });
    await expect(
      runtime.execute(
        'kernel.calendar.event.rsvp',
        { eventId: created.id, rsvpStatus: 'accepted' },
        { actor: asUser('viewer'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'kernel.calendar.event.rsvp',
        { eventId: created.id, rsvpStatus: 'tentative' },
        { actor: asUser('lan'), orgId: orgA },
      ),
    ).resolves.toMatchObject({ eventId: created.id, rsvpStatus: 'tentative' });

    // Dedicated throwaway org verifies ludy_kernel.org_purge deletes calendar_event_attendee ahead of calendar_event
    const purgeOrgId = (await createOrg(runtime, asUser('owner'), 'Cong Ty Purge Cal')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [purgeOrgId, users.lan],
    );
    await runtime.execute(
      'kernel.calendar.event.add',
      {
        startsAt: new Date(startMs).toISOString(),
        endsAt: new Date(endMs).toISOString(),
        timeZone: 'Asia/Ho_Chi_Minh',
        title: 'Purgeable Event',
        kind: 'manual',
        attendeeUserIds: [users.lan],
      },
      { actor: asUser('owner'), orgId: purgeOrgId },
    );

    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query(
        "UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1 AND status = 'active'",
        [purgeOrgId],
      );
      await adminClient.query('COMMIT');
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          purgeOrgId,
          new Date(Date.now() - 40 * DAY_MS),
          users.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * DAY_MS),
          randomUUID(),
        ],
      );
    } finally {
      await adminClient.end();
    }

    const purgeOutcome = await purgeOrg(worker, 30, { ref: purgeOrgId, reason: 'test' });
    expect(purgeOutcome).toMatchObject({
      kind: 'purged',
      orgId: purgeOrgId,
    });
    if (purgeOutcome.kind === 'purged') {
      expect(purgeOutcome.result.counts.deleted['ludy_kernel.calendar_event_attendee']).toBe(1);
      expect(purgeOutcome.result.counts.deleted['ludy_kernel.calendar_event']).toBe(1);
    }

    const remainingAttendees = await sqlAdmin<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM ludy_kernel.calendar_event_attendee WHERE org_id = $1',
      [purgeOrgId],
    );
    expect(remainingAttendees.rows[0]?.n).toBe('0');
    const remainingEvents = await sqlAdmin<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM ludy_kernel.calendar_event WHERE org_id = $1',
      [purgeOrgId],
    );
    expect(remainingEvents.rows[0]?.n).toBe('0');
  });

  it('hardens ludy_kernel.calendar_teammate_busy grants, isolates orgs, and prevents private title/HR/todo leaks (#13333)', async () => {
    // 1. Catalog verification: SECURITY DEFINER, search_path = pg_catalog, pg_temp, EXECUTE strictly ludy_app only.
    const procMeta = await sqlAdmin<{
      prosecdef: boolean;
      proconfig: string[] | null;
      app_exec: boolean;
      pub_exec: boolean;
      worker_exec: boolean;
      reporter_exec: boolean;
      prober_exec: boolean;
      auth_reader_exec: boolean;
    }>(
      `SELECT p.prosecdef,
              p.proconfig,
              has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
              has_function_privilege('ludy_reporter', p.oid, 'EXECUTE') AS reporter_exec,
              has_function_privilege('ludy_prober', p.oid, 'EXECUTE') AS prober_exec,
              has_function_privilege('ludy_auth_reader', p.oid, 'EXECUTE') AS auth_reader_exec
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_kernel' AND p.proname = 'calendar_teammate_busy'`,
    );
    expect(procMeta.rows).toHaveLength(1);
    expect(procMeta.rows[0]).toMatchObject({
      prosecdef: true,
      app_exec: true,
      pub_exec: false,
      worker_exec: false,
      reporter_exec: false,
      prober_exec: false,
      auth_reader_exec: false,
    });
    expect(procMeta.rows[0]?.proconfig ?? []).toContain('search_path=pg_catalog, pg_temp');

    // Direct call from ludy_app without a sealed user GUC context is rejected with 42501.
    await expect(
      pools[0]!.query(
        `SELECT * FROM ludy_kernel.calendar_teammate_busy($1::uuid[], $2::timestamptz, $3::timestamptz)`,
        [[users.lan], new Date().toISOString(), new Date(Date.now() + DAY_MS).toISOString()],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 2. Seed sensitive data for Lan across calendar_event, todo, calendar_agenda (accepted + declined), and HR leave.
    const nowMs = Date.now();
    const evStart = new Date(nowMs + 2 * 3_600_000);
    const evEnd = new Date(nowMs + 3 * 3_600_000);
    const agendaStart = new Date(nowMs + 4 * 3_600_000);
    const agendaEnd = new Date(nowMs + 5 * 3_600_000);
    const declinedStart = new Date(nowMs + 6 * 3_600_000);
    const declinedEnd = new Date(nowMs + 7 * 3_600_000);
    const todoStart = new Date(nowMs + 8 * 3_600_000);
    const leaveYmd = zonedDate('Asia/Ho_Chi_Minh', nowMs + 2 * DAY_MS);
    const leaveMonth = leaveYmd.slice(0, 7);
    const rangeFrom = new Date(nowMs - DAY_MS).toISOString();
    const rangeTo = new Date(nowMs + 5 * DAY_MS).toISOString();

    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, status, title, join_url, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'manual', 'active', 'Secret Executive Salary Review', 'https://meet.google.com/secret-exec-room', $3)`,
      [orgA, randomUUID(), users.lan, evStart, evEnd],
    );

    await sqlAdmin(
      `INSERT INTO ludy_notes.todo (org_id, id, owner_user_id, title, status, due_on, due_at, duration_minutes, time_zone, sort_key)
       VALUES ($1, $2, $3, 'Secret Personal Therapy Todo', 'open', $4, $5, 45, 'Asia/Ho_Chi_Minh', '0009')`,
      [orgA, randomUUID(), users.lan, zonedDate('Asia/Ho_Chi_Minh', todoStart.getTime()), todoStart],
    );

    const connId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'lan-priv@inv-ucal.test', 'Lan Private Google', $4, true)`,
      [orgA, connId, users.lan, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
    );
    await worker.execute(
      'meetings.agenda.replace',
      {
        connectionId: connId,
        from: rangeFrom,
        events: [
          {
            id: 'g-priv-accepted',
            title: 'Lan Confidential M&A Call',
            startsAt: agendaStart.toISOString(),
            endsAt: agendaEnd.toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/secret-ma-call',
            invitees: 3,
            allDay: false,
            rsvpStatus: 'accepted',
          },
          {
            id: 'g-priv-declined',
            title: 'Lan Declined Invite',
            startsAt: declinedStart.toISOString(),
            endsAt: declinedEnd.toISOString(),
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 2,
            allDay: false,
            rsvpStatus: 'declined',
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA },
    );

    const deptId = randomUUID();
    const lanEmpId = randomUUID();
    const namEmpId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, created_by)
       VALUES ($1, $2, $3, 'Phong Ky Thuat', 'ENG', $4)`,
      [orgA, deptId, orgALegalEntityId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, user_id, department_id, created_by)
       VALUES ($1, $2, $3, 'Nguyen Thi Lan', 'active', $4, $5, $6),
              ($1, $7, $3, 'Tran Van Nam', 'active', $8, $5, $6)`,
      [orgA, lanEmpId, orgALegalEntityId, users.lan, deptId, users.owner, namEmpId, users.nam],
    );
    await sqlAdmin(
      `INSERT INTO ludy_hr.leave_request (org_id, id, legal_entity_id, employee_id, department_id, month, start_on, end_on, kind, days, status, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'sickness_bhxh', '1.0', 'approved', 'Confidential Hospital Surgery Diagnosis', $8)`,
      [orgA, randomUUID(), orgALegalEntityId, lanEmpId, deptId, leaveMonth, leaveYmd, users.lan],
    );

    // 3. Peer (nam) requests Lan's overlay: receives ONLY busy & out_of_office blocks, zero private strings.
    const peerRes = await query('nam', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
      teammateUserIds: [users.lan!],
    });
    expect(peerRes.teammates).toHaveLength(1);
    const lanOverlay = peerRes.teammates![0]!;
    expect(lanOverlay.userId).toBe(users.lan);
    expect(lanOverlay.busy.some((b) => b.availability === 'busy')).toBe(true);
    expect(lanOverlay.busy.some((b) => b.availability === 'out_of_office')).toBe(true);
    // Declined agenda block and personal todo must NOT appear in teammate busy blocks.
    expect(lanOverlay.busy.some((b) => Date.parse(b.startsAt) === declinedStart.getTime())).toBe(false);
    expect(lanOverlay.busy.some((b) => Date.parse(b.startsAt) === todoStart.getTime())).toBe(false);
    // Zero sensitive strings anywhere in serialized teammate payload.
    const serialized = JSON.stringify(peerRes.teammates);
    for (const secret of [
      'Secret Executive Salary Review',
      'secret-exec-room',
      'Secret Personal Therapy Todo',
      'Lan Confidential M&A Call',
      'secret-ma-call',
      'Lan Declined Invite',
      'sickness_bhxh',
      'Confidential Hospital Surgery Diagnosis',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // 3b. Viewer and unlinked member (no HR team visibility) see Lan's calendar busy blocks, never HR out_of_office leave.
    const viewerOverlayRes = await query('viewer', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
      teammateUserIds: [users.lan!],
    });
    expect(viewerOverlayRes.teammates?.[0]?.busy.some((b) => b.availability === 'busy')).toBe(true);
    expect(viewerOverlayRes.teammates?.[0]?.busy.some((b) => b.availability === 'out_of_office')).toBe(false);

    const unlinkedOverlayRes = await query('unlinked', {
      from: rangeFrom,
      to: rangeTo,
      timeZone: 'Asia/Ho_Chi_Minh',
      layers: ['my_calendar'],
      teammateUserIds: [users.lan!],
    });
    expect(unlinkedOverlayRes.teammates?.[0]?.busy.some((b) => b.availability === 'busy')).toBe(true);
    expect(unlinkedOverlayRes.teammates?.[0]?.busy.some((b) => b.availability === 'out_of_office')).toBe(false);

    // 4. Cross-org user ID is rejected with 422 CALENDAR_TEAMMATE_NOT_MEMBER.
    await expect(
      query('nam', {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar'],
        teammateUserIds: [users.orgBUser!],
      }),
    ).rejects.toMatchObject({ code: 'CALENDAR_TEAMMATE_NOT_MEMBER', status: 422 });

    // 5. Disabled teammate is rejected with 422 CALENDAR_TEAMMATE_NOT_MEMBER.
    await sqlAdmin(
      `UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`,
      [users.unlinked],
    );
    try {
      await expect(
        query('nam', {
          from: rangeFrom,
          to: rangeTo,
          timeZone: 'Asia/Ho_Chi_Minh',
          layers: ['my_calendar'],
          teammateUserIds: [users.unlinked!],
        }),
      ).rejects.toMatchObject({ code: 'CALENDAR_TEAMMATE_NOT_MEMBER', status: 422 });
    } finally {
      await sqlAdmin(
        `UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`,
        [users.unlinked],
      );
    }

    // 6. More than 5 teammates rejected at contract boundary.
    await expect(
      query('nam', {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar'],
        teammateUserIds: [
          users.owner!,
          users.admin!,
          users.lan!,
          users.unlinked!,
          users.viewer!,
          randomUUID(),
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // 7. When hr & meetings are turned off in apps_off, only calendar_event busy blocks remain.
    await sqlAdmin(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr', 'meetings']::text[] WHERE org_id = $1`,
      [orgA],
    );
    try {
      const offRes = await query('nam', {
        from: rangeFrom,
        to: rangeTo,
        timeZone: 'Asia/Ho_Chi_Minh',
        layers: ['my_calendar'],
        teammateUserIds: [users.lan!],
      });
      const blocks = offRes.teammates?.[0]?.busy ?? [];
      expect(blocks.some((b) => b.availability === 'out_of_office')).toBe(false);
      expect(blocks.some((b) => Date.parse(b.startsAt) === agendaStart.getTime())).toBe(false);
      expect(blocks.some((b) => Date.parse(b.startsAt) === evStart.getTime())).toBe(true);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgA]);
    }
  });
});
