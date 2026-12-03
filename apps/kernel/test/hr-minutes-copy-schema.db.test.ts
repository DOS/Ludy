// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice B) DB integration tests on PostgreSQL 17:
// 1. ludy_hr.record_minutes schema, b_legal_entity trigger (candidate_id and employee_id), c_stamp_consent
//    binding consent_confirmed_by to ctx_user_id(), XOR target check, per-meeting-per-record uniqueness,
//    owner_admin + le_scope RLS, and survival across meeting deletion.
// 2. ludy_meetings.minutes_hr_link M6/H1 RLS (INSERT restricted to owner/admin who is meeting recorder;
//    SELECT/DELETE for recorder/owner/admin only; hidden from attendee readers, members, viewers) and
//    ON DELETE CASCADE on meeting deletion.
// 3. personal_data.find / erase redaction across record_minutes (candidate erasure and free-text JSON
//    summary/decisions/action_items including escaped newlines) and ludy_kernel.org_purge cleanup.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { HR_MINUTES_COPY_NOTICE_VERSION } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('ADR-0063 Slice B schema, RLS, O1 gate, cascade, personal-data & org_purge (#5914)', () => {
  const dbName = `ludy_test_hr_min_b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function inUserTx<T>(userId: string, orgId: string, fn: (c: pg.PoolClient) => Promise<T>, commit = false): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, userId, orgId);
      const res = await fn(client);
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const opts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), opts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store: noBlobs })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrg(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, { issuer: 'slice-b', subject: `${role}-${tag}`, email: `${role}-${tag}@sliceb.test`, name: `${role} ${tag}` });

    const owner = await person('owner');
    const admin = await person('admin');
    const recorder = await person('recorder');
    const attendee = await person('attendee');
    const member = await person('member');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'viewer')`,
      [orgId, admin, recorder, attendee, member, viewer],
    );

    const { rows: entities } = await adminPool.query<{ id: string }>(
      `SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
      [orgId],
    );
    const defaultEntity = entities[0]!.id;
    const branchId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, kind, name, is_default, created_by)
       VALUES ($1, $2, 'branch', 'Branch B', false, $3)`,
      [orgId, branchId, owner],
    );

    return { orgId, owner, admin, recorder, attendee, member, viewer, defaultEntity, branchId };
  }

  it('enforces record_minutes triggers/constraints/RLS and minutes_hr_link cascade + H1/M6 RLS + personal_data + org_purge', async () => {
    const o1 = await seedOrg('rm-1');
    const o2 = await seedOrg('rm-2');

    const candidateId = randomUUID();
    const candidate2Id = randomUUID();
    const employeeId = randomUUID();
    const branchCandidateId = randomUUID();
    const meetingId = randomUUID();
    const copyCandidateId = randomUUID();
    const copyEmployeeId = randomUUID();
    const copyBranchId = randomUUID();
    const linkCandidateId = randomUUID();
    const hash = sha256Hex(Buffer.from('minutes-digest'));

    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, display_name, email)
       VALUES ($1, $2, $3, 'Nguyen Thi Mai', 'mai.candidate@sliceb.example'),
              ($1, $4, $3, 'Tran Van Binh', 'binh.candidate@sliceb.example'),
              ($1, $5, $6, 'Le Branch Candidate', 'branch.candidate@sliceb.example')`,
      [o1.orgId, candidateId, o1.defaultEntity, candidate2Id, branchCandidateId, o1.branchId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name)
       VALUES ($1, $2, $3, 'Pham Van Cuong')`,
      [o1.orgId, employeeId, o1.defaultEntity],
    );
    await adminPool.query(
      `INSERT INTO ludy_meetings.meeting (org_id, id, recorder_user_id, visibility, title, consent_method, consent_confirmed_by, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'attendees', 'Interview Mai', 'told_at_start', $3, '2027-05-01', '2027-05-01')`,
      [o1.orgId, meetingId, o1.recorder],
    );
    await adminPool.query(
      `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id)
       VALUES ($1, $2, $3, $4)`,
      [o1.orgId, randomUUID(), meetingId, o1.attendee],
    );

    // b_legal_entity fills legal_entity_id from candidate_id (interview) and employee_id (one_on_one),
    // and c_stamp_consent binds consent_confirmed_by to ctx_user_id() even when caller supplies another id.
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const resCand = await c.query<{ legal_entity_id: string; consent_confirmed_by: string }>(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, decisions, action_items, feature,
             consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Phong van voi mai.candidate@sliceb.example rat tot', '["De xuat gui thu moi cho mai.candidate@sliceb.example"]'::jsonb,
             '[{"title":"Gui offer cho mai.candidate@sliceb.example","who":"HR","when":"2027-04-12"}]'::jsonb,
             'manual', 'told_at_start', $6, now(), $7, 'Nguyen Thi Mai'
           ) RETURNING legal_entity_id::text AS legal_entity_id, consent_confirmed_by::text AS consent_confirmed_by`,
          [o1.orgId, copyCandidateId, candidateId, meetingId, hash, o1.recorder, HR_MINUTES_COPY_NOTICE_VERSION],
        );
        expect(resCand.rows[0]?.legal_entity_id).toBe(o1.defaultEntity);
        expect(resCand.rows[0]?.consent_confirmed_by).toBe(o1.owner);

        const resEmp = await c.query<{ legal_entity_id: string; consent_confirmed_by: string }>(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, employee_id, meeting_id, language, minutes_key,
             summary, decisions, action_items, feature,
             consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'one_on_one', $3, $4, 'en', $5,
             '1:1 with Pham Van Cuong and mention.notes@sliceb.example in summary',
             '["Follow up:\\nmention.notes@sliceb.example"]'::jsonb,
             '[{"title":"Notify mention.notes@sliceb.example","who":"HR","when":"2027-04-12"}]'::jsonb,
             'meetings.summary', 'in_writing', $6, now(), $7, 'Pham Van Cuong'
           ) RETURNING legal_entity_id::text AS legal_entity_id, consent_confirmed_by::text AS consent_confirmed_by`,
          [o1.orgId, copyEmployeeId, employeeId, meetingId, hash, o1.owner, HR_MINUTES_COPY_NOTICE_VERSION],
        );
        expect(resEmp.rows[0]?.legal_entity_id).toBe(o1.defaultEntity);
        expect(resEmp.rows[0]?.consent_confirmed_by).toBe(o1.owner);

        // Same meeting may also be attached to a second candidate separately.
        await c.query(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Panel note for Binh', 'manual', 'in_invite', $6, now(), $7, 'Tran Van Binh'
           )`,
          [o1.orgId, randomUUID(), candidate2Id, meetingId, hash, o1.recorder, HR_MINUTES_COPY_NOTICE_VERSION],
        );
      },
      true,
    );

    // Branch candidate record_minutes for le_scope check.
    await inUserTx(
      o1.owner,
      o1.orgId,
      async (c) => {
        const resBranch = await c.query<{ legal_entity_id: string }>(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Branch summary', 'manual', 'told_at_start', $6, now(), $7, 'Le Branch Candidate'
           ) RETURNING legal_entity_id::text AS legal_entity_id`,
          [o1.orgId, copyBranchId, branchCandidateId, meetingId, hash, o1.recorder, HR_MINUTES_COPY_NOTICE_VERSION],
        );
        expect(resBranch.rows[0]?.legal_entity_id).toBe(o1.branchId);
      },
      true,
    );

    // Unique index blocks duplicate attach for same (org_id, meeting_id, candidate_id).
    await inUserTx(o1.owner, o1.orgId, async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Duplicate', 'manual', 'told_at_start', $6, now(), $7, 'Nguyen Thi Mai'
           )`,
          [o1.orgId, randomUUID(), candidateId, meetingId, hash, o1.recorder, HR_MINUTES_COPY_NOTICE_VERSION],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    // XOR check rejects interview with employee_id.
    await inUserTx(o1.owner, o1.orgId, async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, employee_id, meeting_id, language, minutes_key,
             summary, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Bad target', 'manual', 'told_at_start', $6, now(), $7, 'Pham Van Cuong'
           )`,
          [o1.orgId, randomUUID(), employeeId, meetingId, hash, o1.recorder, HR_MINUTES_COPY_NOTICE_VERSION],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // JSON shape guard rejects nested objects in decisions and action_items (23514).
    await inUserTx(o1.owner, o1.orgId, async (c) => {
      await c.query('SAVEPOINT sp_decisions_shape');
      await expect(
        c.query(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, decisions, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Nested decision', '[{"nested":"mail@sliceb.example"}]'::jsonb, 'manual', 'told_at_start', $6, now(), $7, 'Nguyen Thi Mai'
           )`,
          [o1.orgId, randomUUID(), candidateId, randomUUID(), hash, o1.owner, HR_MINUTES_COPY_NOTICE_VERSION],
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/RECORD_MINUTES_DECISIONS_SHAPE/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_decisions_shape');

      await c.query('SAVEPOINT sp_action_items_shape');
      await expect(
        c.query(
          `INSERT INTO ludy_hr.record_minutes (
             org_id, id, kind, candidate_id, meeting_id, language, minutes_key,
             summary, action_items, feature, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, consent_subject_name
           ) VALUES (
             $1, $2, 'interview', $3, $4, 'vi', $5,
             'Nested action item', '[{"nested":{"email":"mail@sliceb.example"}}]'::jsonb, 'manual', 'told_at_start', $6, now(), $7, 'Nguyen Thi Mai'
           )`,
          [o1.orgId, randomUUID(), candidateId, randomUUID(), hash, o1.owner, HR_MINUTES_COPY_NOTICE_VERSION],
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/RECORD_MINUTES_ACTION_ITEMS_SHAPE/) });
      await c.query('ROLLBACK TO SAVEPOINT sp_action_items_shape');
    });

    // Seed attendees-only marker on meetingId for M6 visibility and cascade verification.
    await adminPool.query(
      `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [o1.orgId, linkCandidateId, meetingId, copyCandidateId, o1.owner],
    );

    // HR record_minutes RLS: owner/admin read all, entity-scoped admin reads only branchId, member/viewer/other org read 0.
    await inUserTx(o1.admin, o1.orgId, async (c) => {
      const { rows } = await c.query<{ id: string }>('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
      expect(rows.length).toBe(4);
    });
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.admin, o1.branchId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const { rows } = await leClient.query<{ id: string }>('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
      expect(rows.map((r) => r.id)).toEqual([copyBranchId]);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }
    for (const denied of [o1.recorder, o1.attendee, o1.member, o1.viewer]) {
      await inUserTx(denied, o1.orgId, async (c) => {
        const { rows } = await c.query('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
        expect(rows).toEqual([]);
      });
    }
    await inUserTx(o2.owner, o2.orgId, async (c) => {
      const { rows } = await c.query('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
      expect(rows).toEqual([]);
    });

    // Meeting marker M6 RLS: recorder, owner, admin see it; attendee reader, member, viewer see 0 rows.
    for (const allowed of [o1.recorder, o1.owner, o1.admin]) {
      await inUserTx(allowed, o1.orgId, async (c) => {
        const { rows } = await c.query<{ id: string }>('SELECT id FROM ludy_meetings.minutes_hr_link WHERE id = $1', [linkCandidateId]);
        expect(rows.map((r) => r.id)).toEqual([linkCandidateId]);
      });
    }
    for (const hidden of [o1.attendee, o1.member, o1.viewer]) {
      await inUserTx(hidden, o1.orgId, async (c) => {
        const { rows } = await c.query('SELECT id FROM ludy_meetings.minutes_hr_link WHERE id = $1', [linkCandidateId]);
        expect(rows).toEqual([]);
      });
    }

    // Personal-data find & erase:
    // 1. Candidate erasure (mai.candidate@sliceb.example) clears candCopy while leaving empCopy untouched.
    // 2. Free-text mention find & erase (mention.notes@sliceb.example, including a JSON-escaped newline
    //    in decisions) finds and redacts summary, decisions, and action_items on empCopy.
    const foundCandidate = await rt.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: 'mai.candidate@sliceb.example' },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(foundCandidate.matches.some((m) => m.column === 'ludy_hr.record_minutes.summary' && m.rowId === copyCandidateId)).toBe(true);
    expect(foundCandidate.matches.some((m) => m.column === 'ludy_hr.record_minutes.decisions' && m.rowId === copyCandidateId)).toBe(true);
    expect(foundCandidate.matches.some((m) => m.column === 'ludy_hr.record_minutes.action_items' && m.rowId === copyCandidateId)).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'mai.candidate@sliceb.example' },
      { actor: asMfa(o1.owner), orgId: o1.orgId },
    );

    const foundMention = await rt.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: 'mention.notes@sliceb.example' },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(foundMention.matches.some((m) => m.column === 'ludy_hr.record_minutes.summary' && m.rowId === copyEmployeeId)).toBe(true);
    expect(foundMention.matches.some((m) => m.column === 'ludy_hr.record_minutes.decisions' && m.rowId === copyEmployeeId)).toBe(true);
    expect(foundMention.matches.some((m) => m.column === 'ludy_hr.record_minutes.action_items' && m.rowId === copyEmployeeId)).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'mention.notes@sliceb.example' },
      { actor: asMfa(o1.owner), orgId: o1.orgId },
    );

    const afterMentionFind = await rt.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: 'mention.notes@sliceb.example' },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(afterMentionFind.matches.some((m) => m.column.startsWith('ludy_hr.record_minutes.'))).toBe(false);

    const { rows: afterErase } = await adminPool.query<{
      id: string;
      summary: string;
      decisions: unknown;
      action_items: unknown;
      erased_at: Date | null;
    }>(
      'SELECT id, summary, decisions, action_items, erased_at FROM ludy_hr.record_minutes WHERE id = ANY($1::uuid[])',
      [[copyCandidateId, copyEmployeeId]],
    );
    const candCopy = afterErase.find((r) => r.id === copyCandidateId)!;
    const empCopy = afterErase.find((r) => r.id === copyEmployeeId)!;
    expect(candCopy.summary).toBe('[erased]');
    expect(candCopy.decisions).toEqual([]);
    expect(candCopy.action_items).toEqual([]);
    expect(candCopy.erased_at).not.toBeNull();
    expect(empCopy.summary).toBe('1:1 with Pham Van Cuong and [đã xóa] in summary');
    expect(empCopy.decisions).toEqual(['Follow up:\n[đã xóa]']);
    expect(empCopy.action_items).toEqual([{ title: 'Notify [đã xóa]', who: 'HR', when: '2027-04-12' }]);
    expect(empCopy.erased_at).toBeNull();

    // Deleting meetingId cascades linkCandidateId while record_minutes survives.
    await inUserTx(
      o1.recorder,
      o1.orgId,
      async (c) => {
        await c.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [o1.orgId, meetingId]);
      },
      true,
    );
    const { rows: linkLeft } = await adminPool.query(
      'SELECT id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND meeting_id = $2',
      [o1.orgId, meetingId],
    );
    expect(linkLeft).toEqual([]);
    const { rows: hrLeft } = await adminPool.query('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
    expect(hrLeft.length).toBe(4);

    // Re-insert meeting + marker for unlinked copyCandidateId, then run org_purge to confirm both tables purge cleanly.
    const meeting2Id = randomUUID();
    const link2Id = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_meetings.meeting (org_id, id, recorder_user_id, visibility, title, consent_method, consent_confirmed_by, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'attendees', 'Purge check', 'told_at_start', $3, '2027-05-01', '2027-05-01')`,
      [o1.orgId, meeting2Id, o1.recorder],
    );
    await adminPool.query(
      `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [o1.orgId, link2Id, meeting2Id, copyCandidateId, o1.owner],
    );

    const repClient = await adminPool.connect();
    try {
      await repClient.query('BEGIN');
      await repClient.query('SET LOCAL session_replication_role = replica');
      await repClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await repClient.query('COMMIT');
    } catch (err) {
      await repClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      repClient.release();
    }
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
              ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
      [o1.orgId, o1.owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 0 })],
    );

    const purged = await workerRt.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId: o1.orgId },
    );
    expect(purged.counts.deleted['ludy_hr.record_minutes']).toBe(4);
    expect(purged.counts.deleted['ludy_meetings.minutes_hr_link']).toBe(1);
    const { rows: afterPurgeHr } = await adminPool.query('SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1', [o1.orgId]);
    const { rows: afterPurgeMtg } = await adminPool.query('SELECT id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1', [o1.orgId]);
    expect(afterPurgeHr).toEqual([]);
    expect(afterPurgeMtg).toEqual([]);
  });
});
