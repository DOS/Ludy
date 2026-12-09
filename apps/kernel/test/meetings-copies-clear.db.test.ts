// SPDX-License-Identifier: AGPL-3.0-only
// The text a meeting's results were copied into roadmap signals and triage items goes with the meeting (#6037, step 2) on PostgreSQL 17: a roadmap signal's quote becomes NULL (the signal stays, with its counts) and a
// triage item's title becomes the mark and its description NULL (its status, priority and a decline reason a person typed stay), on the recorder's delete, an owner's compliance delete, the recorder's redaction, the text
// retention purge and (for the signal quote and the triage text only, #7594) the draft retention purge, for that meeting's rows of that org only: another meeting's rows, another org's rows with the very same source id and a manual item stay; the audit rows hold counts, never text;
// a backfill clears the copies of meetings deleted before; and the definer refuses a member who is neither the recorder nor an owner or admin, and a context with no org.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, DealUpdateConfirmed, DealUpdateStatus, ProjectPortalLinkMutateResult, ProjectPortalUpdateMutateResult, TranscriptRedactCandidates } from '@ludy/kernel-contract';
import { Runtime, mintContextToken, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.copies-clear' };
const MARK = '[đã xóa]';
// Text no audit row may hold.
const CANARY = 'CANARY_QUOTE_CHOT_GIA_RIENG';

// A blob store that holds nothing: the purge asks it to delete the org's files, and this org has none.
class EmptyStore implements BlobStore {
  async put(_key: string, bytes: Uint8Array) {
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string): Promise<Uint8Array> {
    throw new Error(`missing blob: ${key}`);
  }
  async delete(): Promise<void> {}
}

interface Seeded {
  // The number in the canary text of its rows.
  n: number;
  signalId: string;
  pendingId: string;
  declinedId: string;
}

suite('the copies of a meeting in roadmap signals and triage items (#6037)', () => {
  const dbName = `ludy_test_copies_clear_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let worker: Runtime;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let orgId = '';
  let otherOrgId = '';
  let foreignOrgId = '';
  let boardId = '';
  let projectId = '';
  let otherBoardId = '';
  let otherProjectId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params)).then((r) => r.rows);

  // A meeting of the recorder, ready, with its text kept for a year.
  async function seedMeeting(recorder = 'recorder', org = orgId): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, meetingId, users[recorder]],
    );
    return meetingId;
  }
  let counter = 0;
  // A roadmap signal (a quote, a value) and two triage items (one pending with a description, one declined with a reason a person typed) made from `source`, in `org`.
  async function seedCopies(source: string, org = orgId): Promise<Seeded> {
    counter += 1;
    const board = org === orgId ? boardId : otherBoardId;
    const project = org === orgId ? projectId : otherProjectId;
    const owner = org === orgId ? users.owner : users.owner2;
    const item = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title, created_by) VALUES ($1, $2, 'internal', $3, $4) RETURNING id", [org, board, `Mục ${counter}`, owner]))[0]?.id as string;
    const signalId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_projects.roadmap_signal (org_id, board_id, roadmap_item_id, source_type, source_id, quote_excerpt, deal_value, deal_currency, created_by) VALUES ($1, $2, $3, 'meetings.meeting', $4, $5, 1500000, 'VND', $6) RETURNING id",
        [org, board, item, source, `${CANARY} ${counter}`, owner],
      )
    )[0]?.id as string;
    const pendingId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_projects.project_triage_item (org_id, project_id, source_type, source_id, status, priority, title, description, created_by) VALUES ($1, $2, 'meetings.meeting', $3, 'pending', 'high', $4, $5, $6) RETURNING id",
        [org, project, source, `${CANARY} tiêu đề ${counter}`, `${CANARY} mô tả ${counter}`, owner],
      )
    )[0]?.id as string;
    const declinedId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_projects.project_triage_item (org_id, project_id, source_type, source_id, status, priority, title, description, decline_reason, triaged_by, triaged_at, created_by) VALUES ($1, $2, 'meetings.meeting', $3, 'declined', 'low', $4, $5, 'Không làm trong quý này', $6, now(), $6) RETURNING id",
        [org, project, source, `${CANARY} từ chối ${counter}`, `${CANARY} chi tiết ${counter}`, owner],
      )
    )[0]?.id as string;
    return { n: counter, signalId, pendingId, declinedId };
  }
  const signal = (id: string) => sqlAdmin<{ quote_excerpt: string | null; deal_value: string }>('SELECT quote_excerpt, deal_value::text FROM ludy_projects.roadmap_signal WHERE id = $1', [id]).then((r) => r[0]);
  const triage = (id: string) => sqlAdmin<{ title: string; description: string | null; status: string; priority: string; decline_reason: string | null }>('SELECT title, description, status, priority, decline_reason FROM ludy_projects.project_triage_item WHERE id = $1', [id]).then((r) => r[0]);
  async function expectCopiesGone(s: Seeded): Promise<void> {
    expect(await signal(s.signalId)).toEqual({ quote_excerpt: null, deal_value: '1500000.00' });
    expect(await triage(s.pendingId)).toEqual({ title: MARK, description: null, status: 'pending', priority: 'high', decline_reason: null });
    expect(await triage(s.declinedId)).toEqual({ title: MARK, description: null, status: 'declined', priority: 'low', decline_reason: 'Không làm trong quý này' });
  }
  async function expectCopiesKept(s: Seeded): Promise<void> {
    expect((await signal(s.signalId))?.quote_excerpt).toBe(`${CANARY} ${s.n}`);
    expect((await triage(s.pendingId))?.title).toBe(`${CANARY} tiêu đề ${s.n}`);
    expect((await triage(s.pendingId))?.description).toBe(`${CANARY} mô tả ${s.n}`);
    expect((await triage(s.declinedId))?.title).toBe(`${CANARY} từ chối ${s.n}`);
  }
  const noCanaryInAudit = async () => {
    const rows = await sqlAdmin<{ detail: unknown }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]);
    expect(JSON.stringify(rows.map((r) => r.detail))).not.toContain(CANARY);
  };
  const audit = (command: string, meetingId: string) =>
    sqlAdmin<{ detail: Record<string, unknown> }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND target_id = $3', [orgId, command, meetingId]);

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
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = {
      commands: [...kernelCommands, ...crmCommands, ...projectsCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...projectsQueries, ...meetingsQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'owner2', 'admin', 'recorder', 'attendee']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'copies-clear', subject: key, email: `${key}@copies-clear.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Bản sao')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('owner2'), 'Công ty Khác')).orgId;
    foreignOrgId = (await createOrg(runtime, asUser('owner2'), 'Công ty Ngoại Lai')).orgId;
    await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'admin')", [orgId, users.recorder, users.attendee, users.admin]);
    await exec('recorder', 'crm.pipeline.setup', {});
    await runtime.execute('crm.pipeline.setup', {}, { actor: asUser('owner2'), orgId: foreignOrgId });
    for (const [org, owner, slug] of [[orgId, users.owner, 'bang-a'], [otherOrgId, users.owner2, 'bang-b']] as const) {
      const board = (await sqlAdmin<{ id: string }>('INSERT INTO ludy_projects.roadmap_board (org_id, slug, title, created_by) VALUES ($1, $2, $3, $4) RETURNING id', [org, slug, `Bảng ${slug}`, owner]))[0]?.id as string;
      const project = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, $2, 'org', $3, $3) RETURNING id", [org, `Dự án ${slug}`, owner]))[0]?.id as string;
      if (org === orgId) {
        boardId = board;
        projectId = project;
      } else {
        otherBoardId = board;
        otherProjectId = project;
      }
    }
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('the recorder\'s delete clears that meeting\'s copies and no other row: another meeting, another org with the same source id, a manual item', async () => {
    const gone = await seedMeeting();
    const kept = await seedMeeting();
    const goneCopies = await seedCopies(gone);
    const keptCopies = await seedCopies(kept);
    // Another org's rows that carry the very same source id (a meeting id of its own that happens to match): they are not this org's to clear.
    const foreign = await seedCopies(gone, otherOrgId);
    const manual = (
      await sqlAdmin<{ id: string }>("INSERT INTO ludy_projects.project_triage_item (org_id, project_id, source_type, title, description, created_by) VALUES ($1, $2, 'manual', $3, $3, $4) RETURNING id", [orgId, projectId, `${CANARY} manual`, users.owner])
    )[0]?.id as string;
    await exec('recorder', 'meetings.meeting.delete', { meetingId: gone });
    await expectCopiesGone(goneCopies);
    await expectCopiesKept(keptCopies);
    await expectCopiesKept(foreign);
    expect((await triage(manual))?.title).toBe(`${CANARY} manual`);
    await noCanaryInAudit();
  });

  it('an owner\'s compliance delete, who is not the recorder, clears them too', async () => {
    const byOwner = await seedMeeting('attendee');
    const copies = await seedCopies(byOwner);
    // The owner's compliance delete asks for a second factor within the last five minutes.
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: byOwner }, { actor: { ...asUser('owner'), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) }, orgId });
    await expectCopiesGone(copies);
    await noCanaryInAudit();
  });

  it('the recorder\'s redaction clears them and says how many rows in its audit row; another meeting\'s copies stay', async () => {
    const redacted = await seedMeeting();
    const other = await seedMeeting();
    const phone = '0987 654 321';
    await exec('recorder', 'meetings.summary.save', { meetingId: redacted, summary: `Gọi ${phone} để chốt báo giá.`, decisions: ['Giữ giá cũ'] });
    const copies = await seedCopies(redacted);
    const otherCopies = await seedCopies(other);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: redacted });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    const result = (await exec('recorder', 'meetings.transcript.redact', {
      meetingId: redacted,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    })) as { droppedOwnNotes: number };
    // The answer does not say how many rows of other modules were cleared (#7693: the definer counts rows in private projects and other legal entities too, so a number would tell the recorder that they exist); the audit row does.
    expect(result).toMatchObject({ droppedOwnNotes: 0 });
    expect(result).not.toHaveProperty('clearedCopies');
    await expectCopiesGone(copies);
    expect((await signal(otherCopies.signalId))?.quote_excerpt).toContain(CANARY);
    const rows = await audit('meetings.transcript.redact', redacted);
    // One signal and two items changed.
    expect(rows[0]?.detail).toMatchObject({ meetingId: redacted, clearedCopies: 3, droppedOwnNotes: 0 });
    expect(JSON.stringify(rows[0]?.detail)).not.toContain(CANARY);
    expect(JSON.stringify(rows[0]?.detail)).not.toContain(phone);
  });

  it('the text retention purge clears them when the meeting is due and leaves them when it is not', async () => {
    const early = await seedMeeting();
    const due = await seedMeeting();
    const earlyCopies = await seedCopies(early);
    const dueCopies = await seedCopies(due);
    expect(await worker.execute('meetings.retention.shred', { meetingId: early, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: false });
    expect((await signal(earlyCopies.signalId))?.quote_excerpt).toContain(CANARY);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, due]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    await expectCopiesGone(dueCopies);
    expect((await signal(earlyCopies.signalId))?.quote_excerpt).toContain(CANARY);
    // The purge deletes the meeting, so the delete trigger cleared the copies: the audit row says nothing of a count the command cannot know.
    expect((await audit('meetings.retention.shred', due))[0]?.detail).toMatchObject({ applied: true });
    expect((await audit('meetings.retention.shred', due))[0]?.detail).not.toHaveProperty('clearedCopies');
    expect((await audit('meetings.retention.shred', early))[0]?.detail).toMatchObject({ applied: false });
    await noCanaryInAudit();
  });

  // #7594: a draft shred clears only what can have been made from a draft (the signal quote and the triage text: their sources read the draft lines first). The deal-update note and the portal update draft are made from
  // published minutes only (meetings.deal_update.facts and meetings.portal_update.facts read stage 'published'), so they stay; a delete and the text shred still clear every copy.
  it('the draft retention purge clears the signal quote and the triage text when it deleted rows, leaves a deal-update note and a portal draft made from published minutes, and changes nothing when no draft is due (#7594)', async () => {
    const due = await seedMeeting();
    const young = await seedMeeting();
    const dueCopies = await seedCopies(due);
    const youngCopies = await seedCopies(young);
    // The deal-update note and the portal draft are made from the published minutes; the recorder then re-runs the summary and leaves a draft, which is what expires.
    const dueNote = await seedDealUpdateTask(due);
    const duePortal = await seedPortalDraft(due);
    const youngNote = await seedDealUpdateTask(young);
    for (const meeting of [due, young]) await exec('recorder', 'meetings.summary.save', { meetingId: meeting, summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'] });
    await sqlAdmin("UPDATE ludy_meetings.meeting_result SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'", [orgId, due]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: young, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: false });
    await expectCopiesKept(youngCopies);
    expect((await taskRow(youngNote))?.description).toContain(CANARY);
    expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    await expectCopiesGone(dueCopies);
    // The copies of published minutes survive the draft purge.
    expect(await taskRow(dueNote)).toMatchObject({ source_ref: { type: 'meetings.meeting', id: due, noteFromSource: true } });
    expect((await taskRow(dueNote))?.description).toContain(CANARY);
    expect(await portalRow(duePortal)).toEqual({ title: PORTAL_TITLE, body_md: PORTAL_BODY, status: 'draft' });
    expect((await audit('meetings.retention.shred', due))[0]?.detail).toMatchObject({ applied: true, clearedCopies: 3 });
    expect((await audit('meetings.retention.shred', young))[0]?.detail).toMatchObject({ applied: false });
    await noCanaryInAudit();
  });

  it('the text shred and a delete still clear a deal-update note and a portal draft that the draft purge left (#7594)', async () => {
    const shredded = await seedMeeting();
    const deleted = await seedMeeting();
    const notes = { [shredded]: await seedDealUpdateTask(shredded), [deleted]: await seedDealUpdateTask(deleted) };
    const portals = { [shredded]: await seedPortalDraft(shredded), [deleted]: await seedPortalDraft(deleted) };
    for (const meeting of [shredded, deleted]) await exec('recorder', 'meetings.summary.save', { meetingId: meeting, summary: 'Bản nháp quá hạn.', decisions: ['Chốt'] });
    await sqlAdmin("UPDATE ludy_meetings.meeting_result SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = ANY($2::uuid[]) AND stage = 'draft'", [orgId, [shredded, deleted]]);
    for (const meeting of [shredded, deleted]) {
      expect(await worker.execute('meetings.retention.shred', { meetingId: meeting, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
      expect((await taskRow(notes[meeting] as string))?.description).toContain(CANARY);
      expect((await portalRow(portals[meeting] as string))?.body_md).toBe(PORTAL_BODY);
    }
    // The text shred deletes the meeting and clears every copy.
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, shredded]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: shredded, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    expect((await taskRow(notes[shredded] as string))?.description).toBeNull();
    expect(await portalRow(portals[shredded] as string)).toEqual({ title: MARK, body_md: MARK, status: 'draft' });
    // The recorder's delete does the same.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: deleted });
    expect((await taskRow(notes[deleted] as string))?.description).toBeNull();
    expect(await portalRow(portals[deleted] as string)).toEqual({ title: MARK, body_md: MARK, status: 'draft' });
    await noCanaryInAudit();
  });

  // #7637: the draft shred's own definer writes only the context org's rows, and no one but the worker's system context may run it.
  it('the draft shred leaves another organization\'s copies of the very same source id (#7637)', async () => {
    const due = await seedMeeting();
    const dueCopies = await seedCopies(due);
    // Another org's rows that carry the very same source id (a meeting id of its own that happens to match): not this org's to clear.
    const foreignCopies = await seedCopies(due, otherOrgId);
    await exec('recorder', 'meetings.summary.save', { meetingId: due, summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'] });
    await sqlAdmin("UPDATE ludy_meetings.meeting_result SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'", [orgId, due]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    await expectCopiesGone(dueCopies);
    await expectCopiesKept(foreignCopies);
    await noCanaryInAudit();
  });

  it('ludy_meetings.meeting_draft_copies_clear is granted to the worker login alone, and refused to a user context and to a worker with no context (#7637)', async () => {
    const copies = await seedCopies(await seedMeeting());
    const target = (await sqlAdmin<{ id: string }>('SELECT source_id::text AS id FROM ludy_projects.roadmap_signal WHERE id = $1', [copies.signalId]))[0]!.id;
    const call = 'SELECT ludy_meetings.meeting_draft_copies_clear($1::uuid) AS n';
    // No EXECUTE for the API's or the tenant's login, and the grant list names the worker's login and no one else (the owner's own implicit right and a PUBLIC grant would show up here).
    const fn = 'ludy_meetings.meeting_draft_copies_clear(uuid)';
    const privileges = await sqlAdmin<{ role: string; can_execute: boolean }>(
      `SELECT r AS role, pg_catalog.has_function_privilege(r, '${fn}', 'EXECUTE') AS can_execute FROM pg_catalog.unnest(ARRAY['ludy_tenant', 'ludy_app', 'ludy_worker']) r`,
    );
    expect(privileges).toEqual([
      { role: 'ludy_tenant', can_execute: false },
      { role: 'ludy_app', can_execute: false },
      { role: 'ludy_worker', can_execute: true },
    ]);
    const grantees = await sqlAdmin<{ names: string[] }>(
      `SELECT coalesce(pg_catalog.array_agg(a.grantee::pg_catalog.regrole::text ORDER BY a.grantee::pg_catalog.regrole::text) FILTER (WHERE a.grantee <> 0 AND a.grantee <> p.proowner), '{}') AS names
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
        WHERE p.oid = '${fn}'::pg_catalog.regprocedure AND a.privilege_type = 'EXECUTE'`,
    );
    expect(grantees[0]?.names).toEqual(['ludy_worker']);
    // PUBLIC has no EXECUTE either (grantee 0 would be an entry of its own).
    expect((await sqlAdmin<{ n: number }>(`SELECT pg_catalog.count(*)::int AS n FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a WHERE p.oid = '${fn}'::pg_catalog.regprocedure AND a.grantee = 0`))[0]?.n).toBe(0);
    // The worker's login, with no context: refused by the definer.
    const noContext = await workerPool.connect();
    try {
      expect(await noContext.query(call, [target]).then(() => 'ran').catch((e: Error) => e.message)).toMatch(/MEETINGS_WORKER_ONLY/);
    } finally {
      noContext.release();
    }
    // A session that may run it (a superuser is a member of every role) but is in a signed-in member's context: refused, as only the system actor may.
    const asUserActor = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const token = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', { userId: users.recorder as string, orgId, sessionId: null, aal: 'aal1', mfaAt: null });
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, token]);
        return await c.query(call, [target]).then(() => 'ran').catch((e: Error) => e.message);
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(asUserActor).toMatch(/MEETINGS_WORKER_ONLY/);
    // None of the refusals touched the copies.
    await expectCopiesKept(copies);
  });

  it('the archive replay of a shred clears them (the delete trigger, in the system context)', async () => {
    const gone = await seedMeeting();
    const copies = await seedCopies(gone);
    expect(await worker.execute('meetings.shred.replay', { meetingId: gone }, { actor: SYSTEM, orgId })).toMatchObject({ deleted: true });
    await expectCopiesGone(copies);
  });

  it('a repeat changes nothing: a meeting whose copies are cleared answers zero', async () => {
    const gone = await seedMeeting();
    await seedCopies(gone);
    const asRecorder = async (): Promise<number> => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', { userId: users.recorder as string, orgId, sessionId: null, aal: 'aal1', mfaAt: null })]);
        const res = await client.query<{ n: number }>('SELECT ludy_meetings.meeting_copies_clear($1::uuid) AS n', [gone]);
        await client.query('COMMIT');
        return res.rows[0]?.n ?? -1;
      } finally {
        client.release();
      }
    };
    expect(await asRecorder()).toBe(3);
    expect(await asRecorder()).toBe(0);
  });

  it('refuses a member who is neither the recorder nor an owner or admin, a context with no org, and an unknown meeting for a member', async () => {
    const meeting = await seedMeeting();
    await seedCopies(meeting);
    const call = async (who: string | null, target: string): Promise<string | null> => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        if (who !== null) {
          await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', { userId: users[who] as string, orgId, sessionId: null, aal: 'aal1', mfaAt: null })]);
        }
        await client.query('SELECT ludy_meetings.meeting_copies_clear($1::uuid)', [target]);
        await client.query('ROLLBACK');
        return null;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        return (error as { code?: string }).code ?? 'ERR';
      } finally {
        client.release();
      }
    };
    // Another member of the org, and a context with no org at all.
    expect(await call('attendee', meeting)).toBe('42501');
    expect(await call(null, meeting)).toBe('42501');
    // The recorder of another meeting: this one is not theirs either.
    const theirs = await seedMeeting('attendee');
    expect(await call('recorder', theirs)).toBe('42501');
    // An owner and an admin may, and so may the recorder, and an unknown meeting is refused for a member who is not an owner or admin.
    expect(await call('owner', meeting)).toBeNull();
    expect(await call('admin', meeting)).toBeNull();
    expect(await call('recorder', meeting)).toBeNull();
    expect(await call('recorder', randomUUID())).toBe('42501');
    // A recorder who has since become a viewer may not any more; an owner is not tested as a viewer, and the role goes back.
    await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, users.recorder]);
    try {
      expect(await call('recorder', meeting)).toBe('42501');
    } finally {
      await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, users.recorder]);
    }
    expect(await call('recorder', meeting)).toBeNull();
  });

  it('the backfill of the migration clears the copies of a meeting deleted before and keeps those of a live one and of another org', async () => {
    const live = await seedMeeting();
    const liveCopies = await seedCopies(live);
    // A meeting that is gone: its copies were made while it lived and nothing cleared them.
    const gone = randomUUID();
    const goneCopies = await seedCopies(gone);
    const foreignGone = await seedCopies(gone, otherOrgId);
    // The two statements of the migration, as they are in the file.
    const { readFileSync } = await import('node:fs');
    const file = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/20270420060000_ludy_meetings_copies_clear.sql', import.meta.url)), 'utf8');
    const backfill = file.slice(file.indexOf('-- The backfill:'));
    await admin((c) => c.query(backfill));
    await expectCopiesGone(goneCopies);
    // The other org has no such meeting either: its copies of a missing source are cleared by the same join, each org through its own rows.
    await expectCopiesGone(foreignGone);
    expect((await signal(liveCopies.signalId))?.quote_excerpt).toContain(CANARY);
    // A second run changes nothing.
    await admin((c) => c.query(backfill));
    expect((await signal(liveCopies.signalId))?.quote_excerpt).toContain(CANARY);
  });

  it('the org purge does not call the definer per meeting (it deletes the signals and the triage items itself), while a recorder\'s delete does', async () => {
    // A probe on the two tables counts the UPDATEs the definer makes (the quote becoming NULL, a title becoming the mark), per org; the foreign keys of other tables update these rows too while the purge deletes, which is not the definer's.
    await sqlAdmin('CREATE TABLE public.copies_clear_probe (org_id uuid NOT NULL, tbl text, guc text, depth integer, actor text)');
    await sqlAdmin(`CREATE FUNCTION public.copies_clear_probe_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN INSERT INTO public.copies_clear_probe (org_id, tbl, guc, depth, actor) VALUES (NEW.org_id, TG_TABLE_NAME, pg_catalog.current_setting('ludy.org_purge', true), pg_catalog.pg_trigger_depth(), ludy_kernel.ctx_actor_type()); RETURN NEW; END $$`);
    await sqlAdmin(`CREATE TRIGGER copies_clear_probe BEFORE UPDATE ON ludy_projects.roadmap_signal FOR EACH ROW WHEN (OLD.quote_excerpt IS NOT NULL AND NEW.quote_excerpt IS NULL) EXECUTE FUNCTION public.copies_clear_probe_fn()`);
    await sqlAdmin(`CREATE TRIGGER copies_clear_probe BEFORE UPDATE ON ludy_projects.project_triage_item FOR EACH ROW WHEN (NEW.title = '${MARK}' AND OLD.title IS DISTINCT FROM NEW.title) EXECUTE FUNCTION public.copies_clear_probe_fn()`);
    const probed = async (org: string) => Number((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM public.copies_clear_probe WHERE org_id = $1', [org]))[0]?.n);
    try {
      // Control: a recorder's delete reaches the definer through the trigger, so the probe sees its UPDATEs.
      const mine = await seedMeeting();
      await seedCopies(mine);
      await exec('recorder', 'meetings.meeting.delete', { meetingId: mine });
      expect(await probed(orgId)).toBeGreaterThan(0);

      // The other org is closed by the purge with a meeting and its copies in it.
      const meeting = await seedMeeting('owner2', otherOrgId);
      await seedCopies(meeting, otherOrgId);
      const dayMs = 24 * 60 * 60 * 1000;
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET apps_off = '{}', status = 'offboarding' WHERE org_id = $1::uuid`, [otherOrgId]);
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                  ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
          [otherOrgId, new Date(Date.now() - 40 * dayMs), users.owner2, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
        );
        await c.query('COMMIT');
      });
      const purger = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({ commands: [orgPurgeCommand({ store: new EmptyStore() })], queries: [] });
      const logs: string[] = [];
      const code = await runOrgPurge({ runtime: purger, minDays: 30, log: (l) => logs.push(l), error: (l) => logs.push(l) }, [otherOrgId, '--reason', 'Owner closed the copies test org']);
      expect(code, logs.join('\n')).toBe(0);
      const left = await sqlAdmin<{ signals: number; items: number; meetings: number }>(
        `SELECT (SELECT count(*)::int FROM ludy_projects.roadmap_signal WHERE org_id = $1) AS signals,
                (SELECT count(*)::int FROM ludy_projects.project_triage_item WHERE org_id = $1) AS items,
                (SELECT count(*)::int FROM ludy_meetings.meeting WHERE org_id = $1) AS meetings`,
        [otherOrgId],
      );
      expect(left[0]).toEqual({ signals: 0, items: 0, meetings: 0 });
      // The purge deleted the rows without one UPDATE of them.
      const seenByProbe = await sqlAdmin('SELECT tbl, guc, depth, actor FROM public.copies_clear_probe WHERE org_id = $1', [otherOrgId]);
      expect(seenByProbe, `the probe saw ${JSON.stringify(seenByProbe)} (org purge setting expected ${otherOrgId})`).toEqual([]);
    } finally {
      for (const table of ['roadmap_signal', 'project_triage_item']) await sqlAdmin(`DROP TRIGGER IF EXISTS copies_clear_probe ON ludy_projects.${table}`);
      await sqlAdmin('DROP FUNCTION IF EXISTS public.copies_clear_probe_fn()');
      await sqlAdmin('DROP TABLE IF EXISTS public.copies_clear_probe');
    }
  });

  // #6245: deal-update note (ludy_kernel.task.description) clear + recurring copy skip.
  const seedDealUpdateTask = async (
    meetingId: string,
    opts: { org?: string; recorder?: string; note?: string; step?: string } = {},
  ): Promise<string> => {
    counter += 1;
    const targetOrg = opts.org ?? orgId;
    const who = opts.recorder ?? 'recorder';
    let status = await runtime.query<DealUpdateStatus>('meetings.deal_update.status', { meetingId }, { actor: asUser(who), orgId: targetOrg });
    if (!status.deal || !status.minutesKey) {
      const partyId = (
        await sqlAdmin<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id",
          [targetOrg, `Khách ${counter}`],
        )
      )[0]?.id as string;
      const deal = await runtime.execute<Deal>(
        'crm.deal.create',
        { partyId, title: `Cơ hội ${counter}`, amount: '5000000', expectedClose: '2026-12-31' },
        { actor: asUser(who), orgId: targetOrg },
      );
      await runtime.execute('meetings.link.add', { meetingId, kind: 'deal', targetId: deal.id }, { actor: asUser(who), orgId: targetOrg });
      await runtime.execute(
        'meetings.summary.save',
        { meetingId, summary: `Tóm tắt ${counter}`, decisions: ['Giữ tiến độ'] },
        { actor: asUser(who), orgId: targetOrg },
      );
      await runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, { actor: asUser(who), orgId: targetOrg });
      status = await runtime.query<DealUpdateStatus>('meetings.deal_update.status', { meetingId }, { actor: asUser(who), orgId: targetOrg });
    }
    const confirmed = await runtime.execute<DealUpdateConfirmed>(
      'meetings.deal_update.confirm',
      {
        meetingId,
        dealId: status.deal!.id,
        minutesKey: status.minutesKey as string,
        nextStep: { text: opts.step ?? `Bước tiếp theo ${counter}`, dueOn: null },
        note: opts.note ?? `${CANARY} ghi chú cơ hội ${counter}`,
        orgVisibleAck: true,
      },
      { actor: asUser(who), orgId: targetOrg, idempotencyKey: randomUUID() },
    );
    return confirmed.taskId;
  };
  const taskRow = (id: string, org = orgId) =>
    sqlAdmin<{ id: string; description: string | null; source_ref: Record<string, unknown> | null; revision: number }>(
      'SELECT id, description, source_ref, revision FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
      [org, id],
    ).then((r) => r[0]);
  // A client-portal update draft made from a meeting (projects.portal.update.save_draft with the meeting card's sourceMeetingId, #7196), by the recorder.
  const PORTAL_TITLE = 'Cập nhật cổng từ biên bản đã công bố';
  const PORTAL_BODY = 'Nội dung cổng lấy từ biên bản đã công bố, không phải từ bản nháp.';
  const seedPortalDraft = async (meetingId: string): Promise<string> => {
    counter += 1;
    const project = await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: `Dự án cổng ${counter}`, visibility: 'org' });
    const token = randomBytes(32).toString('base64url');
    const link = await exec<ProjectPortalLinkMutateResult>('recorder', 'projects.portal.link.create', {
      projectId: project.projectId,
      label: `Cổng ${counter}`,
      expiresInDays: 30,
      tokenHash: createHash('sha256').update(token, 'utf8').digest('hex'),
    });
    const saved = await exec<ProjectPortalUpdateMutateResult>('recorder', 'projects.portal.update.save_draft', {
      portalLinkId: link.link.id,
      title: PORTAL_TITLE,
      bodyMd: PORTAL_BODY,
      aiAssisted: true,
      sourceMeetingId: meetingId,
    });
    return saved.update.id;
  };
  const portalRow = (id: string) =>
    sqlAdmin<{ title: string; body_md: string; status: string }>('SELECT title, body_md, status FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2', [orgId, id]).then((r) => r[0]);

  it('delete clears unedited deal-update note (even after status change) and keeps edited, action-item, triage-accepted, other-meeting, and other-org tasks (#6245)', async () => {
    const gone = await seedMeeting();
    const other = await seedMeeting();
    const dealTask = await seedDealUpdateTask(gone);
    const editedTask = await seedDealUpdateTask(gone);
    const otherDealTask = await seedDealUpdateTask(other);
    const foreignMeeting = await seedMeeting('owner2', foreignOrgId);
    const foreignDealTask = await seedDealUpdateTask(foreignMeeting, { org: foreignOrgId, recorder: 'owner2' });
    // Another org's task whose source_ref points at the exact same meeting UUID must stay untouched (org_id scope pin, #7598).
    const foreignSameIdTask = await seedDealUpdateTask(foreignMeeting, { org: foreignOrgId, recorder: 'owner2' });
    await sqlAdmin(
      "UPDATE ludy_kernel.task SET source_ref = jsonb_build_object('type', 'meetings.meeting', 'id', $3::text, 'noteFromSource', true) WHERE org_id = $1 AND id = $2",
      [foreignOrgId, foreignSameIdTask, gone],
    );
    const foreignSameIdBefore = await taskRow(foreignSameIdTask, foreignOrgId);
    expect(foreignSameIdBefore?.source_ref).toEqual({ type: 'meetings.meeting', id: gone, noteFromSource: true });
    expect(foreignSameIdBefore?.description).toContain(CANARY);

    // Moving status to done bumps revision without editing description; noteFromSource stays and the note still clears on delete.
    expect((await taskRow(dealTask))?.source_ref).toEqual({ type: 'meetings.meeting', id: gone, noteFromSource: true });
    await exec('recorder', 'kernel.task.set_status', { id: dealTask, status: 'done' });
    expect((await taskRow(dealTask))?.revision).toBe(2);
    expect((await taskRow(dealTask))?.source_ref).toEqual({ type: 'meetings.meeting', id: gone, noteFromSource: true });

    // Editing the description strips noteFromSource so human-authored text survives delete/redaction/shred.
    const EDITED_NOTE = 'Ghi chú đã được người dùng chỉnh sửa riêng';
    await exec('recorder', 'kernel.task.update', { id: editedTask, description: EDITED_NOTE });
    expect((await taskRow(editedTask))?.source_ref).toEqual({ type: 'meetings.meeting', id: gone });

    // An accepted action item ("type A", source_ref.type = 'meetings.action_item') with a human description keeps its text.
    const seatId = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id) VALUES ($1, $2, 'Kinh doanh', 'kernel', 'member', $3)`, [orgId, seatId, users.recorder]);
    const { itemId } = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: gone,
      title: 'Gửi hợp đồng',
      who: 'Recorder',
      whoUserId: users.recorder,
      when: 'thứ sáu',
      whenDate: null,
      transcriptSeconds: 30,
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: gone, confirmed: true });
    const accepted = await exec<{ taskId: string }>('recorder', 'meetings.action_item.accept', {
      itemId,
      confirmed: true,
      title: 'Gửi hợp đồng',
      due: null,
      positionId: seatId,
    });
    const ACTION_NOTE = 'Mô tả do người phụ trách tự thêm cho việc cần làm';
    await exec('recorder', 'kernel.task.update', { id: accepted.taskId, description: ACTION_NOTE });

    // A triage item accepted from the same meeting ("type A", source_ref.type = 'meetings.meeting' via create_from_triage) keeps its task description.
    const triageId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_projects.project_triage_item (org_id, project_id, source_type, source_id, status, priority, title, description, created_by) VALUES ($1, $2, 'meetings.meeting', $3, 'pending', 'medium', 'Việc từ phân loại', 'Mô tả phân loại đã nhận', $4) RETURNING id",
        [orgId, projectId, gone, users.owner],
      )
    )[0]?.id as string;
    const triaged = await exec<{ taskId: string }>('owner', 'projects.triage.accept', { itemId: triageId });
    expect((await taskRow(triaged.taskId))?.source_ref).toEqual({ type: 'meetings.meeting', id: gone });

    await exec('recorder', 'meetings.meeting.delete', { meetingId: gone });

    expect(await taskRow(dealTask)).toMatchObject({ description: null, source_ref: { type: 'meetings.meeting', id: gone } });
    expect((await taskRow(dealTask))?.source_ref).not.toHaveProperty('noteFromSource');
    expect((await taskRow(editedTask))?.description).toBe(EDITED_NOTE);
    expect((await taskRow(accepted.taskId))?.description).toBe(ACTION_NOTE);
    expect((await taskRow(triaged.taskId))?.description).toBe('Mô tả phân loại đã nhận');
    expect((await taskRow(otherDealTask))?.description).toContain(CANARY);
    expect((await taskRow(foreignDealTask, foreignOrgId))?.description).toContain(CANARY);
    const foreignSameIdAfter = await taskRow(foreignSameIdTask, foreignOrgId);
    expect(foreignSameIdAfter?.description).toContain(CANARY);
    expect(foreignSameIdAfter?.source_ref).toEqual({ type: 'meetings.meeting', id: gone, noteFromSource: true });
    await noCanaryInAudit();
  });

  it('owner delete, redaction, text shred and archive replay each clear the deal-update note, the draft shred leaves it, and audit counts only (#6245, #7594)', async () => {
    // 1) Owner's compliance delete (not the recorder).
    const byAttendee = await seedMeeting('attendee');
    const ownerDelTask = await seedDealUpdateTask(byAttendee, { recorder: 'attendee' });
    await runtime.execute(
      'meetings.meeting.owner_delete',
      { meetingId: byAttendee },
      { actor: { ...asUser('owner'), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) }, orgId },
    );
    expect((await taskRow(ownerDelTask))?.description).toBeNull();

    // 2) Recorder's redaction on a draft after publishing & confirming the deal update.
    const redacted = await seedMeeting();
    const redactTask = await seedDealUpdateTask(redacted);
    const phone = '0987 654 321';
    await exec('recorder', 'meetings.summary.save', { meetingId: redacted, summary: `Gọi ${phone} để chốt lại.`, decisions: ['Giữ giá cũ'] });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: redacted });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    await exec('recorder', 'meetings.transcript.redact', {
      meetingId: redacted,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
    expect((await taskRow(redactTask))?.description).toBeNull();
    const redactAudit = await audit('meetings.transcript.redact', redacted);
    expect(redactAudit[0]?.detail).toMatchObject({ meetingId: redacted, clearedCopies: 1 });
    expect(JSON.stringify(redactAudit[0]?.detail)).not.toContain(CANARY);
    expect(JSON.stringify(redactAudit[0]?.detail)).not.toContain(phone);

    // 3) Draft retention purge (kind: 'draft').
    const draftDue = await seedMeeting();
    const draftTask = await seedDealUpdateTask(draftDue);
    await exec('recorder', 'meetings.summary.save', { meetingId: draftDue, summary: 'Bản nháp quá hạn sau khi cập nhật.', decisions: ['Chốt'] });
    await sqlAdmin("UPDATE ludy_meetings.meeting_result SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'", [orgId, draftDue]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: draftDue, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    // The note is made from published minutes, so the draft purge leaves it (#7594); it counts no cleared copy.
    expect((await taskRow(draftTask))?.description).toContain(CANARY);
    expect((await audit('meetings.retention.shred', draftDue))[0]?.detail).toMatchObject({ applied: true, clearedCopies: 0 });

    // 4) Text retention purge (kind: 'text').
    const textDue = await seedMeeting();
    const textTask = await seedDealUpdateTask(textDue);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, textDue]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: textDue, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    expect((await taskRow(textTask))?.description).toBeNull();

    // 5) Archive replay of a shred.
    const replayed = await seedMeeting();
    const replayTask = await seedDealUpdateTask(replayed);
    expect(await worker.execute('meetings.shred.replay', { meetingId: replayed }, { actor: SYSTEM, orgId })).toMatchObject({ deleted: true });
    expect((await taskRow(replayTask))?.description).toBeNull();
    await noCanaryInAudit();
  });

  it('recurring occurrence of a deal-update task does not copy its description (#6245)', async () => {
    const meeting = await seedMeeting();
    const dealTask = await seedDealUpdateTask(meeting);
    await exec('owner', 'projects.task.add', { projectId, taskId: dealTask });
    await exec('owner', 'projects.task.recurrence.set', {
      projectId,
      taskId: dealTask,
      recurrence: { cadence: 'weekly', interval: 1, weekday: 1, timeZone: 'Asia/Ho_Chi_Minh' },
    });
    await exec('owner', 'kernel.task.set_status', { id: dealTask, status: 'done' });
    await sqlAdmin("UPDATE ludy_projects.project_task SET recurrence_next_at = now() - interval '1 hour' WHERE org_id = $1 AND project_id = $2 AND task_id = $3", [orgId, projectId, dealTask]);
    const advanced = await worker.execute<{ createdTaskId: string | null; reason: string }>(
      'projects.recurring.advance',
      { projectId, taskId: dealTask },
      { actor: SYSTEM, orgId },
    );
    expect(advanced.reason).toBe('advanced');
    expect(advanced.createdTaskId).toBeTruthy();
    const copy = await taskRow(advanced.createdTaskId as string);
    expect(copy?.description).toBeNull();
    expect(copy?.source_ref).toEqual({ type: 'projects.recurring', id: dealTask, via: 'meetings.meeting' });

    // Deleting the meeting still clears the source deal-update task even after recurrence ran.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: meeting });
    expect((await taskRow(dealTask))?.description).toBeNull();
  });

  it('a deal-update note made with an upper-case meeting id goes with the meeting like any other (#7590)', async () => {
    const gone = await seedMeeting();
    const keep = await seedMeeting();
    // The contract's id type takes upper-case hex, and the task keeps the id exactly as it was sent.
    const task = await seedDealUpdateTask(gone.toUpperCase());
    const keptTask = await seedDealUpdateTask(keep.toUpperCase());
    expect((await taskRow(task))?.source_ref).toEqual({ type: 'meetings.meeting', id: gone.toUpperCase(), noteFromSource: true });
    expect((await taskRow(task))?.description).toContain(CANARY);

    await exec('recorder', 'meetings.meeting.delete', { meetingId: gone });
    expect((await taskRow(task))?.description).toBeNull();
    expect((await taskRow(task))?.source_ref).not.toHaveProperty('noteFromSource');
    // Another meeting's note stays.
    expect((await taskRow(keptTask))?.description).toContain(CANARY);
    await noCanaryInAudit();
  });

  it('the #7590 backfill clears the upper-case-id notes of meetings deleted before, and keeps a live meeting\'s, an edited one and a source id that is no uuid', async () => {
    const live = await seedMeeting();
    const liveTask = await seedDealUpdateTask(live.toUpperCase());
    const goneId = randomUUID();
    const insertTask = (org: string, desc: string, sourceRef: Record<string, unknown>) =>
      sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, description, source, source_ref, created_by_type)
         VALUES ($1, 'Bước tiếp theo', $2, 'human', $3::jsonb, 'user') RETURNING id`,
        [org, desc, JSON.stringify(sourceRef)],
      ).then((r) => r[0]?.id as string);
    const upper = goneId.toUpperCase();
    const goneMarked = await insertTask(orgId, `${CANARY} marked`, { type: 'meetings.meeting', id: upper, noteFromSource: true });
    const goneLegacy = await insertTask(orgId, `${CANARY} legacy`, { type: 'meetings.meeting', id: upper });
    const goneEdited = await insertTask(orgId, 'Người dùng đã sửa', { type: 'meetings.meeting', id: upper });
    await exec('owner', 'kernel.task.update', { id: goneEdited, description: 'Người dùng đã sửa bản 2' });
    const foreignGone = await insertTask(foreignOrgId, `${CANARY} foreign`, { type: 'meetings.meeting', id: upper, noteFromSource: true });
    const notAnId = await insertTask(orgId, `${CANARY} not an id`, { type: 'meetings.meeting', id: 'KHONG-PHAI-ID', noteFromSource: true });

    const { readFileSync } = await import('node:fs');
    const file = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/20270512120000_ludy_meetings_copies_clear_lower_id.sql', import.meta.url)), 'utf8');
    const backfill = file.slice(file.indexOf('-- The backfill:'));
    await admin((c) => c.query(backfill));

    expect((await taskRow(goneMarked))?.description).toBeNull();
    expect((await taskRow(goneLegacy))?.description).toBeNull();
    expect((await taskRow(foreignGone, foreignOrgId))?.description).toBeNull();
    expect((await taskRow(liveTask))?.description).toContain(CANARY);
    expect((await taskRow(goneEdited))?.description).toBe('Người dùng đã sửa bản 2');
    // Not a uuid: not this backfill's to touch, and it does not fail on it.
    expect((await taskRow(notAnId))?.description).toContain(CANARY);

    await admin((c) => c.query(backfill));
    expect((await taskRow(liveTask))?.description).toContain(CANARY);
  });

  it('the #7590 backfill also clears an upper-case-id note whose meeting was redacted or draft-shredded after the note was made, in its own org only (#7590)', async () => {
    const meetings = { redacted: await seedMeeting(), shredded: await seedMeeting(), before: await seedMeeting(), audio: await seedMeeting(), none: await seedMeeting(), foreign: await seedMeeting() };
    const insertTask = (org: string, desc: string, id: string) =>
      sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, description, source, source_ref, created_by_type)
         VALUES ($1, 'Bước tiếp theo', $2, 'human', $3::jsonb, 'user') RETURNING id`,
        [org, desc, JSON.stringify({ type: 'meetings.meeting', id: id.toUpperCase(), noteFromSource: true })],
      ).then((r) => r[0]?.id as string);
    const tasks = {
      redacted: await insertTask(orgId, `${CANARY} redacted`, meetings.redacted),
      shredded: await insertTask(orgId, `${CANARY} shredded`, meetings.shredded),
      before: await insertTask(orgId, `${CANARY} before`, meetings.before),
      audio: await insertTask(orgId, `${CANARY} audio`, meetings.audio),
      none: await insertTask(orgId, `${CANARY} none`, meetings.none),
      foreign: await insertTask(orgId, `${CANARY} foreign`, meetings.foreign),
    };
    const later = new Date(Date.now() + 60_000);
    const earlier = new Date(Date.now() - 86_400_000);
    const record = (org: string, meetingId: string, command: string, at: Date, detail: Record<string, unknown>) =>
      sqlAdmin(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, $4, $5, 'ok', 'meetings.meeting', $6, $7, $8::jsonb)`,
        [org, at, users.recorder, command, randomUUID(), meetingId, '0'.repeat(64), JSON.stringify(detail)],
      );
    // A redaction and an applied draft shred after the note was made clear it; a redaction before the note, a shred of another kind and a meeting with no such row do not; another org's row for the same meeting id does not.
    await record(orgId, meetings.redacted, 'meetings.transcript.redact', later, { redactedCount: 1 });
    await record(orgId, meetings.shredded, 'meetings.retention.shred', later, { kind: 'draft', applied: true });
    await record(orgId, meetings.before, 'meetings.transcript.redact', earlier, { redactedCount: 1 });
    await record(orgId, meetings.audio, 'meetings.retention.shred', later, { kind: 'audio', applied: true });
    await record(otherOrgId, meetings.foreign, 'meetings.transcript.redact', later, { redactedCount: 1 });

    const { readFileSync } = await import('node:fs');
    const file = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/20270512120000_ludy_meetings_copies_clear_lower_id.sql', import.meta.url)), 'utf8');
    const backfill = file.slice(file.indexOf('-- The backfill:'));
    await admin((c) => c.query(backfill));
    expect((await taskRow(tasks.redacted))?.description).toBeNull();
    expect((await taskRow(tasks.shredded))?.description).toBeNull();
    expect((await taskRow(tasks.redacted))?.source_ref).not.toHaveProperty('noteFromSource');
    for (const kept of [tasks.before, tasks.audio, tasks.none, tasks.foreign]) expect((await taskRow(kept))?.description, kept).toContain(CANARY);
    // A second run changes nothing.
    await admin((c) => c.query(backfill));
    expect((await taskRow(tasks.none))?.description).toContain(CANARY);
  });

  it('the #6245 backfill clears deal-update notes of meetings deleted before (marked and legacy) and keeps live, edited, and triage tasks', async () => {
    const live = await seedMeeting();
    const liveTask = await seedDealUpdateTask(live);
    const goneId = randomUUID();
    const insertTask = (org: string, desc: string, sourceRef: Record<string, unknown>) =>
      sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, description, source, source_ref, created_by_type)
         VALUES ($1, 'Bước tiếp theo', $2, 'human', $3::jsonb, 'user') RETURNING id`,
        [org, desc, JSON.stringify(sourceRef)],
      ).then((r) => r[0]?.id as string);

    const goneMarked = await insertTask(orgId, `${CANARY} marked`, { type: 'meetings.meeting', id: goneId, noteFromSource: true });
    const goneLegacy = await insertTask(orgId, `${CANARY} legacy`, { type: 'meetings.meeting', id: goneId });
    const goneEdited = await insertTask(orgId, 'Người dùng đã sửa', { type: 'meetings.meeting', id: goneId });
    await exec('owner', 'kernel.task.update', { id: goneEdited, description: 'Người dùng đã sửa bản 2' });
    const foreignGone = await insertTask(foreignOrgId, `${CANARY} foreign`, { type: 'meetings.meeting', id: goneId, noteFromSource: true });

    const triageGoneId = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_projects.project_triage_item (org_id, project_id, source_type, source_id, status, priority, title, description, created_by) VALUES ($1, $2, 'meetings.meeting', $3, 'pending', 'medium', 'Triage cũ', 'Ghi chú phân loại cũ', $4) RETURNING id",
        [orgId, projectId, goneId, users.owner],
      )
    )[0]?.id as string;
    const goneTriaged = await exec<{ taskId: string }>('owner', 'projects.triage.accept', { itemId: triageGoneId });

    const { readFileSync } = await import('node:fs');
    const file = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/20270421110000_ludy_meetings_deal_update_note_clear.sql', import.meta.url)), 'utf8');
    const backfill = file.slice(file.indexOf('-- The backfill:'));
    await admin((c) => c.query(backfill));

    expect((await taskRow(goneMarked))?.description).toBeNull();
    expect((await taskRow(goneLegacy))?.description).toBeNull();
    expect((await taskRow(foreignGone, foreignOrgId))?.description).toBeNull();
    expect((await taskRow(liveTask))?.description).toContain(CANARY);
    expect((await taskRow(goneEdited))?.description).toBe('Người dùng đã sửa bản 2');
    expect((await taskRow(goneTriaged.taskId))?.description).toBe('Ghi chú phân loại cũ');

    // Second run changes nothing.
    await admin((c) => c.query(backfill));
    expect((await taskRow(liveTask))?.description).toContain(CANARY);
  });

  it('text retention shred and archive replay still clear meeting copies when the org is offboarding (#7591)', async () => {
    const early = await seedMeeting();
    const due = await seedMeeting();
    const replayed = await seedMeeting();
    const earlyCopies = await seedCopies(early);
    const dueCopies = await seedCopies(due);
    const replayedCopies = await seedCopies(replayed);
    const earlyTask = await seedDealUpdateTask(early);
    const dueTask = await seedDealUpdateTask(due);
    const replayedTask = await seedDealUpdateTask(replayed);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, due]);

    const setTenantStatus = async (status: 'offboarding' | 'active'): Promise<void> => {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query('UPDATE ludy_kernel.tenant SET status = $2 WHERE org_id = $1::uuid', [orgId, status]);
        await c.query('COMMIT');
      });
    };

    await setTenantStatus('offboarding');
    try {
      expect(await worker.execute('meetings.retention.shred', { meetingId: early, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: false });
      await expectCopiesKept(earlyCopies);
      expect((await taskRow(earlyTask))?.description).toContain(CANARY);

      expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
      await expectCopiesGone(dueCopies);
      expect((await taskRow(dueTask))?.description).toBeNull();
      expect((await audit('meetings.retention.shred', due))[0]?.detail).toMatchObject({ applied: true });
      expect((await audit('meetings.retention.shred', due))[0]?.detail).not.toHaveProperty('clearedCopies');
      await expectCopiesKept(earlyCopies);
      expect((await taskRow(earlyTask))?.description).toContain(CANARY);

      expect(await worker.execute('meetings.shred.replay', { meetingId: replayed }, { actor: SYSTEM, orgId })).toMatchObject({ deleted: true });
      await expectCopiesGone(replayedCopies);
      expect((await taskRow(replayedTask))?.description).toBeNull();
    } finally {
      await setTenantStatus('active');
    }
    await noCanaryInAudit();
  });
});
