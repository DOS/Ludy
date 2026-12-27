// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for #4001 Slice 2 (meetings.transcript.redact_candidates,
// meetings.transcript.redact, and kernel.member_vy.subject_results.drop on PostgreSQL 17):
// - Recorder-only access (rejecting owner, admin, attendee reader, non-reader, viewer, agents, system, cross-org).
// - Deterministic scanning and selective redaction across all 9 draft publish surfaces; near-misses stay untouched.
// - Server re-detection and rejection of stale versions, tampered/shifted client offsets, and duplicates.
// - Published immutability (D3), including meeting.title once any surface is published and accepted action items.
// - Dropping recorder's own private Vy results, cancelling live Vy runs, and dropping draft translations (D5).
// - Zero original values kept (D2), search generated column + MCP minutes read clean after publish, audit counts only, AI off.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  labelProblem,
  type MeetingSearchResult,
  type TranscriptRedactCandidates,
  type TranscriptRedacted,
} from '@ludy/kernel-contract';
import { Runtime, type AgentActor, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { encodeTranscriptResult, meetingsCommands, meetingsQueries, setSummaryEnabled, transcriptSourceKey } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';
import { contextToken } from './context-token.ts';

const SYSTEM_ACTOR: SystemActor = { type: 'system', component: 'redact-test' };

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const EMAIL_PII = 'khach.hang@example.com';
const SPEAKER_EMAIL = 'speaker.line@example.net';
const PHONE_PII = '0912 345 678';
const TITLE_PHONE = '0987 654 321';
const WHO_EMAIL = 'who.contact@example.org';
const WHEN_PHONE = '0901 234 567';
const TAX_PII = '5900000018';
const CCCD_PII = '079091001234';
const BANK_PII = '1900123456789012';
const CHAPTER_PHONE = '0999 888 777';
const ALL_SECRET_TOKENS = [
  'khach.hang',
  'speaker.line',
  'who.contact',
  '0912 345',
  '345 678',
  '0987 654',
  '654 321',
  '0901 234',
  '234 567',
  '5900000018',
  '079091001234',
  '1900123456789012',
  '0999 888',
  '888 777',
  '0911 111',
  '111 222',
];

suite('meeting draft redaction commands (#4001 Slice 2)', () => {
  const dbName = `ludy_test_meetings_redact_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  const exec = <O = unknown>(who: string, name: string, input: unknown, org = orgId) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: org });
  const query = <O = unknown>(who: string, name: string, input: unknown, org = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: org });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => (err as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<R>(text, params)).rows);

  async function waitForBlockedOnPid(holdPid: number, minBlocked = 1): Promise<number[]> {
    for (let i = 0; i < 200; i += 1) {
      const blocked = await sqlAdmin<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid)) ORDER BY pid`,
        [holdPid],
      );
      if (blocked.length >= minBlocked) return blocked.map((r) => r.pid);
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${minBlocked} transaction(s) to block on pid ${holdPid}`);
  }

  async function seedMeeting(
    opts: { recorder?: string; readers?: string[]; title?: string; visibility?: 'attendees' | 'org'; org?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const rec = users[opts.recorder ?? 'recorder'] as string;
    const targetOrg = opts.org ?? orgId;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date
       )
       VALUES ($1, $2, $3, 'vi', now(), now() + interval '30 minutes', 1800, $4, $5, 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, current_date + 365)`,
      [targetOrg, id, opts.title ?? 'Họp định kỳ', rec, opts.visibility ?? 'attendees'],
    );
    for (const reader of opts.readers ?? []) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`,
        [targetOrg, randomUUID(), id, users[reader]],
      );
    }
    return id;
  }

  async function seedOrgAgentActor(): Promise<AgentActor> {
    const agentId = randomUUID();
    const runId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `INSERT INTO ludy_kernel.agent_template (key, module, title, role_key, max_risk, job_description)
         VALUES ('redact.probe', 'meetings', 'Probe', 'member', 'R2', '{}'::jsonb) ON CONFLICT DO NOTHING`,
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'redact.probe', 'Agent Redact', 'org_chart', 'R2', 'active', $3)`,
        [orgId, agentId, users.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'meetings', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
      await c.query('COMMIT');
    });
    return {
      type: 'agent',
      agentId,
      runId,
    };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    pools.push(pool);
    const db = createDb(pool);

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });

    for (const key of ['owner', 'admin', 'recorder', 'attendee', 'other', 'viewer', 'outsider']) {
      users[key] = await upsertIdentity(db, { issuer: 'redact-test', subject: key, email: `${key}@redact.test`, name: key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Org Redact')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.admin, users.recorder, users.attendee, users.other, users.viewer],
    );
    await createOrg(runtime, asUser('outsider'), 'Other Org');
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('allows only the meeting recorder (never owner, admin, attendee reader, non-reader, viewer, agent, member_vy, system, or cross-org)', async () => {
    const meetingId = await seedMeeting({
      readers: ['attendee'],
      title: `Họp với ${TITLE_PHONE}`,
    });
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'Lan', text: `Gọi ${PHONE_PII} hoặc email ${EMAIL_PII}` }],
    });

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates.length).toBe(3);
    const first = scan.candidates[0]!;
    const payload = {
      meetingId,
      confirmed: true as const,
      items: [{ surface: first.surface, targetId: first.targetId, decisionIndex: first.decisionIndex, kind: first.kind, startPos: first.startPos, version: first.version }],
    };

    for (const actorKey of ['attendee', 'viewer']) {
      expect(await refuses(query(actorKey, 'meetings.transcript.redact_candidates', { meetingId })), `scan ${actorKey}`).toBe('FORBIDDEN');
      expect(await refuses(exec(actorKey, 'meetings.transcript.redact', payload)), `redact ${actorKey}`).toBe('FORBIDDEN');
    }
    // Owner and admin who are not readers of an attendees-only meeting see no meeting (RLS); even when added as readers, they cannot scan/redact drafts.
    for (const actorKey of ['owner', 'admin', 'other']) {
      expect(await refuses(query(actorKey, 'meetings.transcript.redact_candidates', { meetingId })), `scan hidden ${actorKey}`).toBe('MEETING_NOT_FOUND');
      expect(await refuses(exec(actorKey, 'meetings.transcript.redact', payload)), `redact hidden ${actorKey}`).toBe('MEETING_NOT_FOUND');
    }
    expect(await refuses(query('outsider', 'meetings.transcript.redact_candidates', { meetingId })), 'scan cross-org').toBe('NOT_A_MEMBER');
    expect(await refuses(exec('outsider', 'meetings.transcript.redact', payload)), 'redact cross-org').toBe('NOT_A_MEMBER');
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)`,
      [orgId, randomUUID(), meetingId, users.owner, randomUUID(), users.admin],
    );
    for (const actorKey of ['owner', 'admin']) {
      expect(await refuses(query(actorKey, 'meetings.transcript.redact_candidates', { meetingId })), `scan reader ${actorKey}`).toBe('FORBIDDEN');
      expect(await refuses(exec(actorKey, 'meetings.transcript.redact', payload)), `redact reader ${actorKey}`).toBe('FORBIDDEN');
    }

    const orgAgent = await seedOrgAgentActor();
    expect(await refuses(runtime.query('meetings.transcript.redact_candidates', { meetingId }, { actor: orgAgent, orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.execute('meetings.transcript.redact', payload, { actor: orgAgent, orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.transcript.redact_candidates', { meetingId }, { actor: SYSTEM_ACTOR, orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.execute('meetings.transcript.redact', payload, { actor: SYSTEM_ACTOR, orgId }))).toBe('FORBIDDEN');

    const vyRun = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.summary',
      subjectType: 'meeting',
      subjectId: meetingId,
    });
    const vyAgentId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`,
        [orgId, users.recorder],
      )
    )[0]!.id;
    const vyActor: AgentActor = {
      type: 'agent',
      agentId: vyAgentId,
      runId: vyRun.runId,
      memberVy: true,
    };
    expect(await refuses(runtime.query('meetings.transcript.redact_candidates', { meetingId }, { actor: vyActor, orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.execute('meetings.transcript.redact', payload, { actor: vyActor, orgId }))).toBe('FORBIDDEN');

    // Clean up live run via the recorder's own redaction.
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', payload);
    expect(done.redactedCount).toBe(1);
    expect(done.cancelledVyRuns).toBe(1);
  });

  it('scans all 9 draft surfaces, skips near-misses, confirms selectively, clears item contact flag, and exposes clean search & MCP reads after publish (with AI off)', async () => {
    const meetingId = await seedMeeting({
      readers: ['attendee'],
      visibility: 'org',
      title: `Họp hợp đồng ${TITLE_PHONE}`,
    });

    // Engage AI org kill switch to verify deterministic operation works identically with AI off (D4).
    const ksId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
       VALUES ($1, $2, 'org', '*', 'AI off test', $3)`,
      [orgId, ksId, users.owner],
    );
    try {
      await exec('recorder', 'meetings.transcript.draft_store', {
        meetingId,
        segments: [
          {
            startSeconds: 0,
            endSeconds: 10,
            speakerLabel: SPEAKER_EMAIL,
            text: `Liên hệ ${EMAIL_PII} hoặc ${PHONE_PII}; giá 1.250.000 đồng năm 2026 cho 120 người (mã 1234567).`,
          },
        ],
      });
      await exec('recorder', 'meetings.summary.save', {
        meetingId,
        summary: `Hóa đơn xuất theo MST ${TAX_PII}, chi phí 50.000.000 đ.`,
        decisions: [`CCCD người đại diện: ${CCCD_PII}`, `Chuyển khoản STK ${BANK_PII}`, 'Hoàn tất trong tháng 11.'],
      });
      const { itemId: flaggedItemId } = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
        meetingId,
        title: `Gọi khách hàng ${PHONE_PII}`,
        who: WHO_EMAIL,
        whoUserId: users.attendee as string,
        when: `Hạn ${WHEN_PHONE}`,
        whenDate: '2026-11-30',
        transcriptSeconds: 0,
      });
      // Create and accept a draft action item into a team task (#6071): it is a draft item like any other for the scan, since the follow-up mail and the draft translations read it; its task keeps the title.
      const posId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
         VALUES ($1, $2, 'Nhân viên', 'kernel', 'member', $3)`,
        [orgId, posId, users.attendee],
      );
      const { itemId: acceptedItemId } = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
        meetingId,
        title: 'Đã giao 0911 111 222',
        who: 'An',
        whoUserId: users.attendee as string,
        when: '',
        whenDate: null,
        transcriptSeconds: null,
      });
      await exec('recorder', 'meetings.action_item.accept', {
        itemId: acceptedItemId,
        confirmed: true,
        title: 'Đã giao 0911 111 222',
        due: null,
        positionId: posId,
      });
      // Insert a draft chapter carrying a phone number (e.g. legacy / model-written row).
      const chapterId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_chapter (org_id, id, meeting_id, stage, position, title, start_seconds, tainted)
         VALUES ($1, $2, $3, 'draft', 1, $4, 0, false)`,
        [orgId, chapterId, meetingId, `Phần 1 gọi ${CHAPTER_PHONE}`],
      );

      const beforeItems = await query<{ items: Array<{ id: string; flags: string[] }> }>('recorder', 'meetings.result.get', { meetingId });
      expect(beforeItems.items.find((i) => i.id === flaggedItemId)?.flags).toEqual(['contact_in_title']);

      const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
      expect(scan.titleEditable).toBe(true);
      expect(scan.truncated).toBe(false);

      const summaryBySurface = scan.candidates.map((c) => `${c.surface}:${c.kind}:${c.decisionIndex ?? ''}:${c.matchText}`);
      expect(summaryBySurface).toEqual([
        `meeting.title:phone::${TITLE_PHONE}`,
        `transcript_segment.text:email::${EMAIL_PII}`,
        `transcript_segment.text:phone::${PHONE_PII}`,
        `transcript_segment.speaker_label:email::${SPEAKER_EMAIL}`,
        `meeting_result.summary:tax_code::${TAX_PII}`,
        `meeting_result.decision:national_id:0:${CCCD_PII}`,
        `meeting_result.decision:bank_account:1:${BANK_PII}`,
        `action_item.title:phone::${PHONE_PII}`,
        'action_item.title:phone::0911 111 222',
        `action_item.who_drafted:email::${WHO_EMAIL}`,
        `action_item.when_drafted:phone::${WHEN_PHONE}`,
        `meeting_chapter.title:phone::${CHAPTER_PHONE}`,
      ]);
      // Near-misses were not proposed; the accepted draft item was (it is listed above, and it is the one candidate that belongs to the accepted item).
      expect(scan.candidates.some((c) => c.matchText.includes('1.250.000') || c.matchText.includes('2026'))).toBe(false);
      expect(scan.candidates.filter((c) => c.targetId === acceptedItemId).map((c) => c.matchText)).toEqual(['0911 111 222']);

      // Selectively confirm ALL EXCEPT the chapter phone first.
      const confirmedItems = scan.candidates.slice(0, -1).map((c) => ({
        surface: c.surface,
        targetId: c.targetId,
        decisionIndex: c.decisionIndex,
        kind: c.kind,
        startPos: c.startPos,
        version: c.version,
      }));
      const firstPass = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
        meetingId,
        confirmed: true,
        items: confirmedItems,
      });
      expect(firstPass.redactedCount).toBe(11);
      // The accepted item's task was made from the title as it was, and keeps it: the result says so.
      expect(firstPass.tasksKeepTitle).toBe(1);
      expect(firstPass.countsByKind).toEqual({
        email: 3,
        phone: 5,
        national_id: 1,
        tax_code: 1,
        bank_account: 1,
      });

      // Unconfirmed chapter phone stayed untouched; confirmed items were hidden with typed marks.
      const rescan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
      expect(rescan.candidates.map((c) => `${c.surface}:${c.matchText}`)).toEqual([`meeting_chapter.title:${CHAPTER_PHONE}`]);

      // Now confirm the remaining chapter phone.
      const last = rescan.candidates[0]!;
      const secondPass = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
        meetingId,
        confirmed: true,
        items: [{ surface: last.surface, targetId: last.targetId, decisionIndex: null, kind: last.kind, startPos: last.startPos, version: last.version }],
      });
      expect(secondPass.redactedCount).toBe(1);
      expect(secondPass.countsByKind.phone).toBe(1);

      const finalScan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
      expect(finalScan.candidates).toEqual([]);

      // Action item flag cleared once phone number was removed.
      const afterItems = await query<{ items: Array<{ id: string; flags: string[]; title: string }> }>('recorder', 'meetings.result.get', { meetingId });
      const itemView = afterItems.items.find((i) => i.id === flaggedItemId);
      expect(itemView?.title).toBe(`Gọi khách hàng ${REDACTION_MARK_BY_KIND.phone}`);
      expect(itemView?.flags).toEqual([]);

      // Publish and publish transcript segments for downstream search & MCP verification.
      await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
      await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]);

      // Search generated column & meetings.search contain zero hidden values and return no hit for hidden PII.
      for (const q of ['0912', 'khach', '5900000018', '1900123456789012', '079091001234']) {
        const hits = await query<MeetingSearchResult>('attendee', 'meetings.search', { q });
        expect(hits.hits, `search ${q}`).toEqual([]);
      }
      const markHits = await query<MeetingSearchResult>('attendee', 'meetings.search', { q: 'thoai' });
      expect(markHits.hits).toHaveLength(1);
      expect(markHits.hits[0]?.text).toContain(REDACTION_MARK_BY_KIND.phone);
      expect(markHits.hits[0]?.speakerLabel).toBe(REDACTION_MARK_BY_KIND.email);
    } finally {
      // Release AI org kill switch before MCP grant check (mcp_grant_standing checks org kill switch).
      await sqlAdmin(`DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1 AND id = $2`, [orgId, ksId]);
    }

    // MCP company grant read (ludy_meeting_minutes & ludy_meetings_search) sees only marks, zero original values.
    const grantId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Client', 'client.example.test', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '7 days', $3, 'company', NULL)`,
      [orgId, grantId, users.owner, `c-${grantId}`, `o-${grantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: users.owner as string,
      aal: 'aal1',
      mcp: { grantId, clientId: `c-${grantId}`, clientName: 'Client', scopes: ['ludy.read'], kind: 'company' },
    };
    const minutes = await runtime.query<{
      title: string;
      summaryLines: string[];
      decisions: string[];
      actions: Array<{ title: string; who: string | null }>;
    }>('meetings.mcp.minutes', { meetingId }, { actor: mcpActor, orgId });
    expect(minutes.title).toBe(`Họp hợp đồng ${REDACTION_MARK_BY_KIND.phone}`);
    expect(minutes.summaryLines.join('\n')).toContain(REDACTION_MARK_BY_KIND.tax_code);
    expect(minutes.decisions[0]).toContain(REDACTION_MARK_BY_KIND.national_id);
    expect(minutes.decisions[1]).toContain(REDACTION_MARK_BY_KIND.bank_account);
    expect(minutes.actions.some((a) => a.title.includes(REDACTION_MARK_BY_KIND.phone) && a.who === REDACTION_MARK_BY_KIND.email)).toBe(true);

    const mcpBlob = JSON.stringify(minutes);
    for (const secret of ALL_SECRET_TOKENS) {
      expect(mcpBlob, `mcp leaked ${secret}`).not.toContain(secret);
    }
    const mcpSearchSecret = await runtime.query<{ items: unknown[] }>('meetings.mcp.search', { q: '5900000018' }, { actor: mcpActor, orgId });
    expect(mcpSearchSecret.items).toEqual([]);

    // D2 + Audit: hidden tokens exist nowhere in DB tables (except the unrelated accepted task row above) or audit detail.
    const auditRows = await sqlAdmin<{ command: string; detail: Record<string, unknown> }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command IN ('meetings.transcript.redact', 'meetings.transcript.redact_candidates', 'kernel.member_vy.subject_results.drop')
       ORDER BY id`,
      [orgId],
    );
    const auditText = JSON.stringify(auditRows);
    for (const secret of ALL_SECRET_TOKENS) {
      expect(auditText, `audit leaked ${secret}`).not.toContain(secret);
    }
    const redactAudit = auditRows.filter((r) => r.command === 'meetings.transcript.redact');
    expect(redactAudit.length).toBeGreaterThanOrEqual(2);
    expect(
      redactAudit.some(
        (r) =>
          r.detail.meetingId === meetingId &&
          r.detail.redactedCount === 11 &&
          r.detail.emailCount === 3 &&
          r.detail.phoneCount === 5 &&
          r.detail.nationalIdCount === 1 &&
          r.detail.taxCodeCount === 1 &&
          r.detail.bankAccountCount === 1 &&
          r.detail.countsByKind === undefined,
      ),
    ).toBe(true);

    // Check D2 across DB tables for this meeting.
    const dbDump = await sqlAdmin(
      `SELECT row_to_json(t)::text AS row FROM (
         SELECT m.title,
                (SELECT json_agg(s.text || ' ' || s.speaker_label) FROM ludy_meetings.transcript_segment s WHERE s.meeting_id = m.id) AS segs,
                (SELECT json_agg(r.summary || ' ' || r.decisions::text) FROM ludy_meetings.meeting_result r WHERE r.meeting_id = m.id) AS res,
                (SELECT json_agg(i.title || ' ' || i.who_drafted || ' ' || i.when_drafted) FROM ludy_meetings.action_item i WHERE i.meeting_id = m.id) AS items,
                (SELECT json_agg(c.title) FROM ludy_meetings.meeting_chapter c WHERE c.meeting_id = m.id) AS chaps
         FROM ludy_meetings.meeting m WHERE m.id = $1
       ) t`,
      [meetingId],
    );
    const dumpStr = JSON.stringify(dbDump);
    for (const secret of ALL_SECRET_TOKENS) {
      expect(dumpStr, `DB still holds ${secret}`).not.toContain(secret);
    }
  });

  it('rejects stale updated_at, untrusted/shifted client offsets, wrong kinds, and duplicates atomically', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp ổn định' });
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [
        { startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Số một ${PHONE_PII}` },
        { startSeconds: 6, endSeconds: 10, speakerLabel: 'Bình', text: `Email ${EMAIL_PII}` },
      ],
    });

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates).toHaveLength(2);
    const [first, second] = scan.candidates as [typeof scan.candidates[0], typeof scan.candidates[0]];

    // Reject duplicate selection.
    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [
            { surface: first.surface, targetId: first.targetId, decisionIndex: null, kind: first.kind, startPos: first.startPos, version: first.version },
            { surface: first.surface, targetId: first.targetId, decisionIndex: null, kind: first.kind, startPos: first.startPos, version: first.version },
          ],
        }),
      ),
    ).toBe('REDACTION_DUPLICATE_SELECTION');

    // Reject tampered/shifted startPos even when another item is valid -> atomic rollback.
    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [
            { surface: first.surface, targetId: first.targetId, decisionIndex: null, kind: first.kind, startPos: first.startPos, version: first.version },
            { surface: second.surface, targetId: second.targetId, decisionIndex: null, kind: second.kind, startPos: 1, version: second.version },
          ],
        }),
      ),
    ).toBe('REDACTION_SPAN_MISMATCH');

    // Reject wrong kind for valid offset -> atomic rollback.
    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [
            { surface: first.surface, targetId: first.targetId, decisionIndex: null, kind: 'email', startPos: first.startPos, version: first.version },
          ],
        }),
      ),
    ).toBe('REDACTION_SPAN_MISMATCH');

    // Edit second segment so its version becomes stale, then submit both -> atomic REDACTION_STALE.
    await exec('recorder', 'meetings.transcript.correct', { segmentId: second.targetId, text: `Email mới ${EMAIL_PII}` });
    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [
            { surface: first.surface, targetId: first.targetId, decisionIndex: null, kind: first.kind, startPos: first.startPos, version: first.version },
            { surface: second.surface, targetId: second.targetId, decisionIndex: null, kind: second.kind, startPos: second.startPos, version: second.version },
          ],
        }),
      ),
    ).toBe('REDACTION_STALE');

    // Neither segment changed after all failed attempts.
    const unchanged = await sqlAdmin<{ text: string }>(
      `SELECT text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds`,
      [orgId, meetingId],
    );
    expect(unchanged.map((r) => r.text)).toEqual([`Số một ${PHONE_PII}`, `Email mới ${EMAIL_PII}`]);
  });

  // #4540: a mark is longer than the value it replaces, so a field close to its cap can grow past it. The command refuses the whole redaction instead of cutting the end of the user's text.
  it('removes a procedure saved as a note from this meeting\'s transcript when the recorder redacts it, and leaves the note of another meeting (#5888)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có quy trình' });
    const otherMeetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp khác có quy trình' });
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }],
    });
    // Two procedure notes, written the way notes.note.from_meeting_procedure writes them (this suite does not register the Notes module).
    const noteIds: string[] = [];
    for (const source of [meetingId, otherMeetingId]) {
      const row = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id)
         VALUES ($1, $2, 'private', 'Quy trình', '1. Gọi khách (00:00)', true, $3) RETURNING id`,
        [orgId, users.recorder, source],
      );
      noteIds.push(row[0]!.id);
    }
    const left = async () => (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.note WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, noteIds])).map((r) => r.id);
    expect((await left()).sort()).toEqual([...noteIds].sort());

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const onText = scan.candidates.filter((c) => c.surface === 'transcript_segment.text');
    expect(onText.length).toBeGreaterThanOrEqual(1);
    const result = (await exec('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: onText.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: null, kind: c.kind, startPos: c.startPos, version: c.version })),
    })) as { droppedOwnNotes: number };
    // The note of this meeting is gone; the other meeting's note stays. The answer says how many of the recorder's own notes went, so the screen can tell them (#7693).
    expect(await left()).toEqual([noteIds[1]]);
    expect(result).toMatchObject({ droppedOwnNotes: 1 });
    // The number of copies cleared in other modules is not in the answer (#7693), only in the audit row.
    expect(result).not.toHaveProperty('clearedCopies');
    expect(await redactAudit(meetingId)).toMatchObject({ droppedOwnNotes: 1, droppedOtherNotes: 0 });
  });

  it('removes an org note saved from this meeting\'s summary, an attendee\'s included, when the recorder redacts it, and leaves the summary note of another meeting (#6036)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có tóm tắt lưu thành ghi chú' });
    const otherMeetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp khác có tóm tắt' });
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }],
    });
    // Two shared summary notes, written the way notes.note.from_meeting_summary writes them (this suite does not register the Notes module): by an attendee, org visible, kind 'summary'.
    const noteIds: string[] = [];
    for (const source of [meetingId, otherMeetingId]) {
      const row = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id, source_kind)
         VALUES ($1, $2, 'org', 'Tóm tắt họp', 'Liên hệ khách để chốt giá.', true, $3, 'summary') RETURNING id`,
        [orgId, users.attendee, source],
      );
      noteIds.push(row[0]!.id);
    }
    const left = async () => (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.note WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, noteIds])).map((r) => r.id);
    expect((await left()).sort()).toEqual([...noteIds].sort());

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const onText = scan.candidates.filter((c) => c.surface === 'transcript_segment.text');
    expect(onText.length).toBeGreaterThanOrEqual(1);
    const result = (await exec('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: onText.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: null, kind: c.kind, startPos: c.startPos, version: c.version })),
    })) as { droppedOwnNotes: number };
    expect(await left()).toEqual([noteIds[1]]);
    // An attendee's note goes too, but it is not the recorder's: the answer does not count it (it would tell them another member saved a note), the audit row does (#7693).
    expect(result.droppedOwnNotes).toBe(0);
    expect(JSON.stringify(result)).not.toContain('Other');
    expect(await redactAudit(meetingId)).toMatchObject({ droppedOwnNotes: 0, droppedOtherNotes: 1 });
  });

  // #7693: the redaction deletes every member's notes and personal to-dos made from the meeting, and tells the recorder only how many are their own.
  async function redactWithPhone(meetingId: string): Promise<Record<string, unknown>> {
    await exec('recorder', 'meetings.transcript.draft_store', { meetingId, segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }] });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const onText = scan.candidates.filter((c) => c.surface === 'transcript_segment.text');
    expect(onText.length).toBeGreaterThanOrEqual(1);
    return (await exec('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: onText.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: null, kind: c.kind, startPos: c.startPos, version: c.version })),
    })) as Record<string, unknown>;
  }
  const redactAudit = async (meetingId: string): Promise<Record<string, unknown>> =>
    (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.redact' AND detail ->> 'meetingId' = $2 ORDER BY occurred_at DESC LIMIT 1`,
        [orgId, meetingId],
      )
    )[0]?.detail ?? {};

  it('counts a personal to-do made from the meeting for its owner, the recorder, and deletes the to-do of another member without counting it (#7693)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có việc cá nhân' });
    const todo = async (who: string) =>
      (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, sort_key, source_meeting_id) VALUES ($1, $2, 'Việc từ cuộc họp', 'V', $3) RETURNING id`,
          [orgId, users[who], meetingId],
        )
      )[0]!.id;
    const mine = await todo('recorder');
    const theirs = await todo('attendee');
    const result = await redactWithPhone(meetingId);
    expect(await sqlAdmin(`SELECT id FROM ludy_notes.todo WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, [mine, theirs]])).toEqual([]);
    expect(result).toMatchObject({ droppedOwnNotes: 1 });
    expect(await redactAudit(meetingId)).toMatchObject({ droppedOwnNotes: 1, droppedOtherNotes: 1 });
  });

  it('with the recorder\'s own note and another member\'s private note, the answer shows only the recorder\'s and the audit row holds the other (#7693)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có ghi chú của hai người' });
    const note = async (who: string, visibility: 'private' | 'org') =>
      (
        await sqlAdmin<{ id: string }>(
          // A private note is a procedure (the default kind), a note saved for the org is a summary, as the two erasure tests above seed them.
          visibility === 'org'
            ? `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id, source_kind)
               VALUES ($1, $2, $4, 'Ghi chú', 'Nội dung', true, $3, 'summary') RETURNING id`
            : `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id)
               VALUES ($1, $2, $4, 'Ghi chú', 'Nội dung', true, $3) RETURNING id`,
          [orgId, users[who], meetingId, visibility],
        )
      )[0]!.id;
    const ids = [await note('recorder', 'private'), await note('recorder', 'org'), await note('attendee', 'private')];
    const result = await redactWithPhone(meetingId);
    // All three are deleted, whoever wrote them.
    expect(await sqlAdmin(`SELECT id FROM ludy_notes.note WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, ids])).toEqual([]);
    // The answer: the recorder's two only; nothing in it tells that another member's private note existed.
    expect(result.droppedOwnNotes).toBe(2);
    expect(Object.keys(result).filter((k) => /other/i.test(k))).toEqual([]);
    // The audit row: the other member's count, ids and counts only.
    const audit = await redactAudit(meetingId);
    expect(audit).toMatchObject({ droppedOwnNotes: 2, droppedOtherNotes: 1 });
    expect(JSON.stringify(audit)).not.toContain('Nội dung');
  });

  it('refuses a redaction whose marks would push a field past its cap, whole, and cuts nothing', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'] });
    // 72 characters (the cap of a speaker label is 80) holding five phone numbers: each mark is 10 characters longer than its number.
    // Made-up numbers only (the PII scan refuses a plausible one): sequences and repeated digits.
    const label = [PHONE_PII, TITLE_PHONE, '0911 111 222', '0922 222 111', '0933 333 444'].join(' / ');
    expect(label.length).toBeLessThanOrEqual(80);
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: label, text: 'Xin chào mọi người.' }],
    });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const onLabel = scan.candidates.filter((c) => c.surface === 'transcript_segment.speaker_label');
    expect(onLabel.length).toBeGreaterThanOrEqual(2);
    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: onLabel.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: null, kind: c.kind, startPos: c.startPos, version: c.version })),
        }),
      ),
    ).toBe('REDACTION_TOO_LONG');
    const after = await sqlAdmin<{ speaker_label: string; text: string }>('SELECT speaker_label, text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(after.map((r) => r.speaker_label)).toEqual([label]);
    expect(after.map((r) => r.text)).toEqual(['Xin chào mọi người.']);
  });

  it('keeps published rows immutable (D3) and refuses meeting.title redaction once any surface is published', async () => {
    const meetingId = await seedMeeting({
      readers: ['attendee'],
      title: `Họp bảo mật ${TITLE_PHONE}`,
    });
    const pubSegId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1, $2, $3, 0, 5, 'Lan', $4, 'published')`,
      [orgId, pubSegId, meetingId, `Dòng đã công bố ${PHONE_PII}`],
    );
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Tóm tắt ${TAX_PII}`, decisions: [] });
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });

    // Create a fresh draft summary after publish: draft summary is editable, published items & meeting title are NOT.
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Nháp mới ${EMAIL_PII}`, decisions: [] });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.titleEditable).toBe(false);
    expect(scan.candidates.map((c) => `${c.surface}:${c.matchText}`)).toEqual([`meeting_result.summary:${EMAIL_PII}`]);

    const pubSegVer = (
      await sqlAdmin<{ v: string }>(
        `SELECT pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ludy_meetings.transcript_segment WHERE id = $1`,
        [pubSegId],
      )
    )[0]!.v;
    const titleVer = (
      await sqlAdmin<{ v: string }>(
        `SELECT pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ludy_meetings.meeting WHERE id = $1`,
        [meetingId],
      )
    )[0]!.v;
    const pubRes = (
      await sqlAdmin<{ id: string; v: string }>(
        `SELECT id, pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ludy_meetings.meeting_result WHERE meeting_id = $1 AND stage = 'published'`,
        [meetingId],
      )
    )[0]!;

    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [{ surface: 'transcript_segment.text', targetId: pubSegId, decisionIndex: null, kind: 'phone', startPos: 18, version: pubSegVer }],
        }),
      ),
    ).toBe('REDACTION_PUBLISHED_IMMUTABLE');

    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [{ surface: 'meeting.title', targetId: meetingId, decisionIndex: null, kind: 'phone', startPos: 13, version: titleVer }],
        }),
      ),
    ).toBe('REDACTION_PUBLISHED_IMMUTABLE');

    expect(
      await refuses(
        exec('recorder', 'meetings.transcript.redact', {
          meetingId,
          confirmed: true,
          items: [{ surface: 'meeting_result.summary', targetId: pubRes.id, decisionIndex: null, kind: 'tax_code', startPos: 9, version: pubRes.v }],
        }),
      ),
    ).toBe('REDACTION_PUBLISHED_IMMUTABLE');

    // Draft summary redaction still succeeds and leaves published rows untouched.
    const draftItem = scan.candidates[0]!;
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: [{ surface: draftItem.surface, targetId: draftItem.targetId, decisionIndex: null, kind: draftItem.kind, startPos: draftItem.startPos, version: draftItem.version }],
    });
    expect(done.redactedCount).toBe(1);

    const checkPub = await sqlAdmin<{ text: string }>(`SELECT text FROM ludy_meetings.transcript_segment WHERE id = $1`, [pubSegId]);
    expect(checkPub[0]?.text).toBe(`Dòng đã công bố ${PHONE_PII}`);
    const checkPubSum = await sqlAdmin<{ summary: string }>(`SELECT summary FROM ludy_meetings.meeting_result WHERE id = $1`, [pubRes.id]);
    expect(checkPubSum[0]?.summary).toBe(`Tóm tắt ${TAX_PII}`);
  });

  it('drops recorder private Vy results, cancels live Vy runs, and drops draft translations (D5) while preserving other meetings and published reader translations', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp D5' });
    const secondMeetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp D5 khác' });

    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }],
    });
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Gọi ${PHONE_PII}`, decisions: [] });

    // Seed recorder's finished Vy results on meetingId (transcribe + summary) and another meeting, plus an attendee published translation on secondMeeting.
    const rTranscribe = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.transcribe',
      subjectType: 'meeting',
      subjectId: meetingId,
    });
    await exec('recorder', 'kernel.member_vy.result.store', {
      runId: rTranscribe.runId,
      outcome: { status: 'ready', body: JSON.stringify({ v: 1, p: ['An'], s: [[0, 5, 0, `Liên hệ ${PHONE_PII}`]] }) },
    });
    const rSummary = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.summary',
      subjectType: 'meeting',
      subjectId: meetingId,
    });
    await exec('recorder', 'kernel.member_vy.result.store', {
      runId: rSummary.runId,
      outcome: { status: 'ready', body: JSON.stringify({ summary: `Gọi ${PHONE_PII}`, decisions: [], items: [], dropped: 0 }) },
    });
    // Live in-flight run for meetings.live_notes on meetingId.
    const rLive = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.live_notes',
      subjectType: 'meeting',
      subjectId: meetingId,
    });
    // Control run on secondMeetingId (must survive!).
    const rOtherMeeting = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.summary',
      subjectType: 'meeting',
      subjectId: secondMeetingId,
    });
    await exec('recorder', 'kernel.member_vy.result.store', {
      runId: rOtherMeeting.runId,
      outcome: { status: 'ready', body: JSON.stringify({ summary: 'An toàn', decisions: [], items: [], dropped: 0 }) },
    });

    // Seed recorder's draft translations (transcript + summary) and an immutable published translation for attendee on meetingId.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.translation (org_id, meeting_id, member_user_id, kind, target_language, source_stage, source_hash, body)
       VALUES ($1, $2, $3, 'transcript', 'en', 'draft', $5, $6::jsonb),
              ($1, $2, $3, 'summary', 'en', 'draft', $5, '[]'::jsonb),
              ($1, $2, $4, 'summary', 'en', 'published', $5, '[]'::jsonb)`,
      [orgId, meetingId, users.recorder, users.attendee, 'a'.repeat(64), JSON.stringify([{ k: 'k1', h: 'a'.repeat(64), t: `Call ${PHONE_PII}`, s: 'ok', c: [] }])],
    );

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates).toHaveLength(2);

    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: scan.candidates.map((c) => ({
        surface: c.surface,
        targetId: c.targetId,
        decisionIndex: c.decisionIndex,
        kind: c.kind,
        startPos: c.startPos,
        version: c.version,
      })),
    });

    expect(done).toMatchObject({
      meetingId,
      redactedCount: 2,
      droppedVyResults: 3,
      cancelledVyRuns: 1,
      droppedTranslations: 2,
    });

    // Recorder's Vy results for meetingId are gone; live run is cancelled and cannot store later; copy_result refuses.
    const vyLeft = await sqlAdmin<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = $2 AND subject_id = $3`,
      [orgId, users.recorder, meetingId],
    );
    expect(Number(vyLeft[0]?.c)).toBe(0);
    const liveRunRow = await sqlAdmin<{ status: string; error: string }>(
      `SELECT status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2`,
      [orgId, rLive.runId],
    );
    expect(liveRunRow[0]).toEqual({ status: 'cancelled', error: 'SUBJECT_REDACTED' });

    expect(await refuses(exec('recorder', 'meetings.transcript.copy_result', { meetingId, runId: rTranscribe.runId }))).toBe('TRANSCRIPT_RESULT_NOT_FOUND');
    setSummaryEnabled(true);
    try {
      expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: rSummary.runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    } finally {
      setSummaryEnabled(false);
    }
    expect(await refuses(exec('recorder', 'kernel.member_vy.result.store', { runId: rLive.runId, outcome: { status: 'ready', body: '{}' } }))).toBe(
      'VY_RUN_NOT_LIVE',
    );

    // Control result on secondMeetingId and attendee's published translation stayed untouched.
    const vyOtherLeft = await sqlAdmin<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = $2 AND subject_id = $3`,
      [orgId, users.recorder, secondMeetingId],
    );
    expect(Number(vyOtherLeft[0]?.c)).toBe(1);

    const transRows = await sqlAdmin<{ member_user_id: string; kind: string; source_stage: string }>(
      `SELECT member_user_id, kind, source_stage FROM ludy_meetings.translation WHERE org_id = $1 AND meeting_id = $2`,
      [orgId, meetingId],
    );
    expect(transRows).toEqual([{ member_user_id: users.attendee, kind: 'summary', source_stage: 'published' }]);

    // Standalone kernel.member_vy.subject_results.drop respects member_only RLS (attendee drop never touches recorder's secondMeetingId result).
    const attendeeDrop = await exec<{ removed: number; cancelled: number }>('attendee', 'kernel.member_vy.subject_results.drop', {
      subjectType: 'meeting',
      subjectId: secondMeetingId,
    });
    expect(attendeeDrop).toEqual({ subjectType: 'meeting', subjectId: secondMeetingId, cancelled: 0, removed: 0 });
    const vyOtherStill = await sqlAdmin<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = $2 AND subject_id = $3`,
      [orgId, users.recorder, secondMeetingId],
    );
    expect(Number(vyOtherStill[0]?.c)).toBe(1);
    expect(await refuses(runtime.execute('kernel.member_vy.subject_results.drop', { subjectType: 'meeting', subjectId: secondMeetingId }, { actor: SYSTEM_ACTOR, orgId }))).toBe('FORBIDDEN');
    expect(await refuses(exec('recorder', 'kernel.member_vy.subject_results.drop', { subjectType: 'Meeting free text', subjectId: secondMeetingId }))).toBe(
      'VALIDATION',
    );
  });

  it('blanks the live transcript preview of the meeting when it redacts, keeping where the preview has read, and leaves the preview of another meeting alone (#4557)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp 4557 xem trước' });
    const other = await seedMeeting({ title: 'Họp 4557 khác' });
    const runId = randomUUID();
    const line = (m: string, seq: number, text: string, source: string | null = null) =>
      sqlAdmin(
        `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text, source_run_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '2 days')`,
        [orgId, randomUUID(), m, seq, seq * 10, seq * 10 + 10, text, source],
      );
    await line(meetingId, 0, `Gọi ${PHONE_PII} nhé`, runId);
    await line(meetingId, 1, '');
    await line(meetingId, 2, `Email ${EMAIL_PII}`);
    await line(other, 0, `Gọi ${PHONE_PII} nhé`);
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Liên hệ ${PHONE_PII}`, decisions: [] });

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    // The preview is not a surface of the scan: no candidate names a live line.
    expect(JSON.stringify(scan)).not.toContain('live_line');
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
    expect(done.redactedCount).toBe(scan.candidates.length);

    // Every line is a silent piece now, at the same seq and times: nothing of the text is left and the preview still reads on from its last line (seq 2), so the next window does not read the audio again.
    const lines = await sqlAdmin<{ seq: number; start_seconds: number; end_seconds: number; text: string; source_run_id: string | null; old: boolean }>(
      `SELECT seq, start_seconds, end_seconds, text, source_run_id, created_at < now() - interval '1 day' AS old FROM ludy_meetings.live_line WHERE org_id = $1 AND meeting_id = $2 ORDER BY seq`,
      [orgId, meetingId],
    );
    // The run the line came from and the day it was written stay as they were (the taint's source and the expiry clock), only the text is gone.
    expect(lines).toEqual([
      { seq: 0, start_seconds: 0, end_seconds: 10, text: '', source_run_id: runId, old: true },
      { seq: 1, start_seconds: 10, end_seconds: 20, text: '', source_run_id: null, old: true },
      { seq: 2, start_seconds: 20, end_seconds: 30, text: '', source_run_id: null, old: true },
    ]);
    // The other meeting's preview is untouched, and the audit holds the count of lines that held text (never a word of them).
    expect(await sqlAdmin<{ text: string }>(`SELECT text FROM ludy_meetings.live_line WHERE org_id = $1 AND meeting_id = $2`, [orgId, other])).toEqual([{ text: `Gọi ${PHONE_PII} nhé` }]);
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.redact' AND detail ->> 'meetingId' = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [orgId, meetingId],
    );
    expect(audit[0]?.detail).toMatchObject({ clearedLiveLines: 2 });
    expect(JSON.stringify(audit)).not.toContain(PHONE_PII);
  });

  it('fails closed with VY_RUN_BUSY on out-of-order concurrent Vy run creation and retries ascending new runs cleanly', async () => {
    const mRace = await seedMeeting({ readers: ['attendee'], title: 'Họp B2 concurrency' });
    const r1 = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
      feature: 'meetings.summary',
      subjectType: 'meeting',
      subjectId: mRace,
    });
    await exec('recorder', 'kernel.member_vy.result.store', {
      runId: r1.runId,
      outcome: { status: 'ready', body: '{}' },
    });
    const vyAgentId = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`,
        [orgId, users.recorder],
      )
    )[0]!.id;

    const r0Id = '00000000-0000-7000-8000-000000000001';

    const seedLowUuidRun = async (runId: string) => {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(`SET LOCAL session_replication_role = replica`);
        await c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, finished_at, expires_at)
           VALUES ($1, $2, $3, 'meetings', 'meetings.title', 'succeeded', true, now(), now(), now() + interval '30 minutes')`,
          [orgId, runId, vyAgentId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, status, body, private_read, expires_at, created_at)
           VALUES ($1, $2, $3, 'meetings.title', 'meeting', $4, 'ready', '{}', true, now() + interval '30 days', now())`,
          [orgId, users.recorder, runId, mRace],
        );
        await c.query('COMMIT');
      });
    };

    const cHold = new pg.Client({ connectionString: adminUrl });
    await cHold.connect();
    try {
      const holdPid = (await cHold.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

      // Case A: a newly committed run whose UUID <= maxLockedRunId must fail closed with 409 VY_RUN_BUSY (zero silent skip).
      await cHold.query('BEGIN');
      await cHold.query(`SELECT id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, r1.runId]);
      const pBusy = exec('recorder', 'kernel.member_vy.subject_results.drop', { subjectType: 'meeting', subjectId: mRace });
      await waitForBlockedOnPid(holdPid);
      await seedLowUuidRun(r0Id);
      await cHold.query('COMMIT');
      expect(await refuses(pBusy)).toBe('VY_RUN_BUSY');

      const stillTwo = await sqlAdmin<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`,
        [orgId, mRace],
      );
      expect(Number(stillTwo[0]?.c)).toBe(2);

      // Case B: a newly committed run whose UUID > maxLockedRunId retries in ascending order and drops all 3 cleanly.
      await cHold.query('BEGIN');
      await cHold.query(`SELECT id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, r1.runId]);
      const pRetry = exec<{ cancelled: number; removed: number }>('recorder', 'kernel.member_vy.subject_results.drop', {
        subjectType: 'meeting',
        subjectId: mRace,
      });
      await waitForBlockedOnPid(holdPid);
      await exec('recorder', 'kernel.member_vy.run.start', {
        feature: 'meetings.live_notes',
        subjectType: 'meeting',
        subjectId: mRace,
      });
      await cHold.query('COMMIT');

      expect(await pRetry).toEqual({ subjectType: 'meeting', subjectId: mRace, cancelled: 1, removed: 3 });
      const zeroLeft = await sqlAdmin<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`,
        [orgId, mRace],
      );
      expect(Number(zeroLeft[0]?.c)).toBe(0);
    } finally {
      await cHold.query('ROLLBACK').catch(() => {});
      await cHold.end();
    }
  });

  it('locks meeting before reading member_vy.result.get in transcript, summary (and notes enhance), and chapters copy_result (#4415)', async () => {
    const mRaceCopy = await seedMeeting({ readers: ['attendee'], title: 'Họp 4415 lock order' });

    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: mRaceCopy,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }],
    });

    const startAndStore = async (feature: string, body: string, targetMeetingId = mRaceCopy) => {
      const started = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
        feature,
        subjectType: 'meeting',
        subjectId: targetMeetingId,
      });
      await exec('recorder', 'kernel.member_vy.result.store', {
        runId: started.runId,
        outcome: { status: 'ready', body },
      });
      return started.runId;
    };

    const cHold = new pg.Client({ connectionString: adminUrl });
    await cHold.connect();
    setSummaryEnabled(true);
    try {
      const holdPid = (await cHold.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

      const assertBlockedUntilRedactDrops = async (opts: {
        seedDraft: () => Promise<void>;
        feature: string;
        resultBody: string;
        copyCommand: string;
        expectedCode: string;
      }) => {
        await opts.seedDraft();
        const resultRunId = await startAndStore(opts.feature, opts.resultBody);
        const rHold = await exec<{ runId: string }>('recorder', 'kernel.member_vy.run.start', {
          feature: 'meetings.title',
          subjectType: 'meeting',
          subjectId: mRaceCopy,
        });
        const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: mRaceCopy });
        expect(scan.candidates.length).toBeGreaterThanOrEqual(1);

        await cHold.query('BEGIN');
        await cHold.query(`SELECT id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, rHold.runId]);
        const pRedact = exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
          meetingId: mRaceCopy,
          confirmed: true,
          items: scan.candidates.map((c) => ({
            surface: c.surface,
            targetId: c.targetId,
            decisionIndex: c.decisionIndex,
            kind: c.kind,
            startPos: c.startPos,
            version: c.version,
          })),
        });
        const [redactPid] = await waitForBlockedOnPid(holdPid, 1);

        // The copy command must block on ludy_meetings.meeting (held by pRedact) BEFORE calling kernel.member_vy.result.get.
        const pCopy = refuses(exec('recorder', opts.copyCommand, { meetingId: mRaceCopy, runId: resultRunId }));
        await waitForBlockedOnPid(redactPid!, 1);

        await cHold.query('COMMIT');

        const redacted = await pRedact;
        expect(redacted.redactedCount).toBe(scan.candidates.length);
        expect(redacted.droppedVyResults).toBe(2);
        expect(redacted.cancelledVyRuns).toBe(1);
        expect(await pCopy).toBe(opts.expectedCode);
      };

      await assertBlockedUntilRedactDrops({
        seedDraft: async () => {
          await exec('recorder', 'meetings.transcript.draft_store', {
            meetingId: mRaceCopy,
            segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Liên hệ ${PHONE_PII}` }],
          });
        },
        feature: 'meetings.transcribe',
        resultBody: encodeTranscriptResult([{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: `Chép lại ${PHONE_PII}` }]),
        copyCommand: 'meetings.transcript.copy_result',
        expectedCode: 'TRANSCRIPT_RESULT_NOT_FOUND',
      });

      await assertBlockedUntilRedactDrops({
        seedDraft: async () => {
          await exec('recorder', 'meetings.summary.save', {
            meetingId: mRaceCopy,
            summary: `Email ${EMAIL_PII}`,
            decisions: [],
          });
        },
        feature: 'meetings.summary',
        resultBody: JSON.stringify({ template: 'general', summary: `Tóm tắt ${EMAIL_PII}`, decisions: [], items: [], dropped: 0 }),
        copyCommand: 'meetings.summary.copy_result',
        expectedCode: 'SUMMARY_RESULT_NOT_FOUND',
      });

      await assertBlockedUntilRedactDrops({
        seedDraft: async () => {
          await exec('recorder', 'meetings.summary.save', {
            meetingId: mRaceCopy,
            summary: `Nháp ${PHONE_PII}`,
            decisions: [],
          });
        },
        feature: 'meetings.summary',
        resultBody: JSON.stringify({
          template: 'general',
          enhanced: { sections: [{ key: null, lines: [{ own: true, text: `Ghi chú ${EMAIL_PII}`, seconds: null }] }] },
          summary: '',
          decisions: [],
          items: [],
          dropped: 0,
        }),
        copyCommand: 'meetings.summary.copy_result',
        expectedCode: 'SUMMARY_RESULT_NOT_FOUND',
      });

      await assertBlockedUntilRedactDrops({
        seedDraft: async () => {
          await exec('recorder', 'meetings.chapters.save', {
            meetingId: mRaceCopy,
            chapters: [{ title: 'Phần gọi', startSeconds: 0 }],
          });
          const draftChapId = (
            await sqlAdmin<{ id: string }>(
              `SELECT id FROM ludy_meetings.meeting_chapter WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'`,
              [orgId, mRaceCopy],
            )
          )[0]!.id;
          await sqlAdmin(
            `UPDATE ludy_meetings.meeting_chapter SET title = $1 WHERE org_id = $2 AND id = $3`,
            [`Phần gọi ${CHAPTER_PHONE}`, orgId, draftChapId],
          );
        },
        feature: 'meetings.chapters',
        resultBody: JSON.stringify({ chapters: [{ title: `Chương ${CHAPTER_PHONE}`, startSeconds: 0 }], dropped: 0 }),
        copyCommand: 'meetings.chapters.copy_result',
        expectedCode: 'SUMMARY_RESULT_NOT_FOUND',
      });

      // All draft surfaces stay redacted and zero private Vy results remain.
      const segRows = await sqlAdmin<{ text: string }>(
        `SELECT text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, mRaceCopy],
      );
      expect(segRows).toEqual([{ text: `Liên hệ ${REDACTION_MARK_BY_KIND.phone}` }]);
      const resRows = await sqlAdmin<{ summary: string }>(
        `SELECT summary FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, mRaceCopy],
      );
      expect(resRows).toEqual([{ summary: `Nháp ${REDACTION_MARK_BY_KIND.phone}` }]);
      const chapRows = await sqlAdmin<{ title: string }>(
        `SELECT title FROM ludy_meetings.meeting_chapter WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, mRaceCopy],
      );
      expect(chapRows).toEqual([{ title: `Phần gọi ${REDACTION_MARK_BY_KIND.phone}` }]);
      const vyLeft = await sqlAdmin<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`,
        [orgId, mRaceCopy],
      );
      expect(Number(vyLeft[0]?.c)).toBe(0);

      // Concurrent same-command copy_result calls serialize on ludy_meetings.meeting with zero lock-upgrade deadlock.
      const mSerial = await seedMeeting({ readers: ['attendee'], title: 'Họp 4415 serialize' });

      const rT1 = await startAndStore(
        'meetings.transcribe',
        encodeTranscriptResult([{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Bản sạch 1' }]),
        mSerial,
      );
      const rT2 = await startAndStore(
        'meetings.transcribe',
        encodeTranscriptResult([{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Bản sạch 2' }]),
        mSerial,
      );
      const [t1, t2] = await Promise.all([
        exec<{ stored: number }>('recorder', 'meetings.transcript.copy_result', { meetingId: mSerial, runId: rT1 }),
        exec<{ stored: number }>('recorder', 'meetings.transcript.copy_result', { meetingId: mSerial, runId: rT2 }),
      ]);
      expect(t1.stored).toBe(1);
      expect(t2.stored).toBe(1);

      // A result carries the key of the lines it was made from (#5922); the lines are the ones the two copies above left.
      const serialKey = async (): Promise<string> => {
        const lines = await sqlAdmin<{ s: string; e: string; label: string; text: string; stage: string }>(
          `SELECT start_seconds::text AS s, end_seconds::text AS e, speaker_label AS label, text, stage FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds, id`,
          [orgId, mSerial],
        );
        const shown = lines.some((l) => l.stage === 'draft') ? lines.filter((l) => l.stage === 'draft') : lines;
        return transcriptSourceKey(shown.map((l) => ({ startSeconds: Number(l.s), endSeconds: Number(l.e), speakerLabel: l.label, text: l.text })));
      };
      const rS = await startAndStore(
        'meetings.summary',
        JSON.stringify({ template: 'general', summary: 'Tóm tắt sạch', decisions: [], items: [], dropped: 0, sourceKey: await serialKey() }),
        mSerial,
      );
      const [s1, s2] = await Promise.allSettled([
        exec('recorder', 'meetings.summary.copy_result', { meetingId: mSerial, runId: rS }),
        exec('recorder', 'meetings.summary.copy_result', { meetingId: mSerial, runId: rS }),
      ]);
      const sFulfilled = [s1, s2].filter((r) => r.status === 'fulfilled');
      const sRejected = [s1, s2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(sFulfilled).toHaveLength(1);
      expect(sRejected).toHaveLength(1);
      expect((sRejected[0]!.reason as { code?: string }).code).toBe('SUMMARY_ALREADY_COPIED');

      const rC = await startAndStore(
        'meetings.chapters',
        JSON.stringify({ chapters: [{ title: 'Chương sạch', startSeconds: 0 }], dropped: 0, sourceKey: await serialKey() }),
        mSerial,
      );
      const [ch1, ch2] = await Promise.allSettled([
        exec('recorder', 'meetings.chapters.copy_result', { meetingId: mSerial, runId: rC }),
        exec('recorder', 'meetings.chapters.copy_result', { meetingId: mSerial, runId: rC }),
      ]);
      const chFulfilled = [ch1, ch2].filter((r) => r.status === 'fulfilled');
      const chRejected = [ch1, ch2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(chFulfilled).toHaveLength(1);
      expect(chRejected).toHaveLength(1);
      expect((chRejected[0]!.reason as { code?: string }).code).toBe('CHAPTERS_ALREADY_COPIED');
    } finally {
      setSummaryEnabled(false);
      await cHold.query('ROLLBACK').catch(() => {});
      await cHold.end();
    }
  });

  const surfacePick = (scan: TranscriptRedactCandidates, targetId: string, surface: string) => scan.candidates.find((c) => c.targetId === targetId && c.surface === surface)!;
  const itemsOf = (candidates: TranscriptRedactCandidates['candidates']) =>
    candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: null, kind: c.kind, startPos: c.startPos, version: c.version }));

  // An accepted draft action item is scanned like any other draft item (#6071): the follow-up mail drafted from the draft and the draft translations read EVERY draft item whatever its status, so a value left
  // in it would go out, and the publish shares it with the rest (#7522), so it must be scanned before it reaches the readers. Its task was made from the title as it was and keeps it; the result says how many.
  it('scans and redacts an accepted draft action item, so the follow-up draft no longer carries the value, and says its task keeps the title (#6071)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có việc đã nhận' });
    const withTask = randomUUID();
    const taskId = randomUUID();
    const noTask = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [orgId, taskId, `Gửi báo giá cho ${EMAIL_PII}`]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, task_id) VALUES ($1, $2, $3, $4, 'draft', 'accepted', $5)`,
      [orgId, withTask, meetingId, `Gửi báo giá cho ${EMAIL_PII}`, taskId],
    );
    await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status) VALUES ($1, $2, $3, $4, 'draft', 'accepted')`, [orgId, noTask, meetingId, `Gọi lại ${PHONE_PII}`]);
    const draft = () => query<{ facts: unknown }>('recorder', 'meetings.followup.draft', { meetingId, stage: 'draft' });
    // The path the review found: the follow-up draft of the unpublished draft carries both titles, accepted or not.
    const before = JSON.stringify(await draft());
    expect(before).toContain(EMAIL_PII);
    expect(before).toContain(PHONE_PII);

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates.map((c) => `${c.surface}:${c.matchText}`).sort()).toEqual([`action_item.title:${EMAIL_PII}`, `action_item.title:${PHONE_PII}`].sort());
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(scan.candidates) });
    expect(done.redactedCount).toBe(2);
    // Only the item that has a task counts: the task keeps its title.
    expect(done.tasksKeepTitle).toBe(1);
    // The recorder is told which task to open and edit: its id, never its title (it holds the redacted value).
    expect(done.taskIds).toEqual([taskId]);
    expect(done.tasksOpenable).toBe(1);
    expect(JSON.stringify(done)).not.toContain(EMAIL_PII);

    const after = JSON.stringify(await draft());
    expect(after).not.toContain(EMAIL_PII);
    expect(after).not.toContain(PHONE_PII);
    expect(after).toContain(REDACTION_MARK_BY_KIND.email);
    const rows = await sqlAdmin<{ id: string; title: string; status: string; task_id: string | null }>('SELECT id, title, status, task_id FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(rows.find((r) => r.id === withTask)).toMatchObject({ title: `Gửi báo giá cho ${REDACTION_MARK_BY_KIND.email}`, status: 'accepted', task_id: taskId });
    expect(rows.find((r) => r.id === noTask)).toMatchObject({ title: `Gọi lại ${REDACTION_MARK_BY_KIND.phone}`, status: 'accepted', task_id: null });
    // The task made from the item is another module's row and is left as it was.
    expect((await sqlAdmin<{ title: string }>('SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, taskId]))[0]?.title).toContain(EMAIL_PII);
    // A published item stays immutable: an accepted item that was published (a reader accepted it) is refused.
    const published = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status) VALUES ($1, $2, $3, $4, 'published', 'accepted')`, [orgId, published, meetingId, `Đã công bố ${PHONE_PII}`]);
    const publishedVer = (await sqlAdmin<{ v: string }>(`SELECT pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ludy_meetings.action_item WHERE id = $1`, [published]))[0]!.v;
    expect(await refuses(exec('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: [{ surface: 'action_item.title', targetId: published, decisionIndex: null, kind: 'phone', startPos: 11, version: publishedVer }] }))).toBe(
      'REDACTION_PUBLISHED_IMMUTABLE',
    );
  });

  // The tasks made from redacted items are listed and counted for the recorder only if the recorder may open them (#6090, #7725): a task of a private project they are not part of is omitted from the answer and recorded in the audit row alone.
  it('lists and counts only the tasks of redacted accepted items that the recorder may open, recording hidden ones in audit only (#6090, #7725)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp có việc ở nhiều nơi' });
    const otherMeeting = await seedMeeting({ title: 'Họp khác' });
    const project = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án riêng', 'private', $2, $2) RETURNING id`, [orgId, users.owner]))[0]?.id as string;
    const task = async (title: string, inPrivateProject: boolean) => {
      const id = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [orgId, id, title]);
      if (inPrivateProject) await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`, [orgId, project, id, users.owner]);
      return id;
    };
    const item = async (meeting: string, title: string, taskId: string) =>
      sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, task_id) VALUES ($1, $2, $3, $4, 'draft', 'accepted', $5)`, [orgId, randomUUID(), meeting, title, taskId]);
    const open = await task(`Gửi báo giá cho ${EMAIL_PII}`, false);
    const hidden = await task(`Gọi lại ${PHONE_PII}`, true);
    const ofOther = await task('Việc của họp khác', false);
    await item(meetingId, `Gửi báo giá cho ${EMAIL_PII}`, open);
    await item(meetingId, `Gọi lại ${PHONE_PII}`, hidden);
    await item(otherMeeting, 'Việc của họp khác', ofOther);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(scan.candidates) });
    // Only the task the recorder may open is counted and listed; the hidden private-project task is in the audit row alone.
    expect(done.tasksKeepTitle).toBe(1);
    expect(done.taskIds).toEqual([open]);
    expect(done.tasksOpenable).toBe(1);
    expect(JSON.stringify(done)).not.toContain(hidden);
    expect(JSON.stringify(done)).not.toContain('Hidden');
    expect(await redactAudit(meetingId)).toMatchObject({ tasksKeepTitle: 1, tasksKeepTitleHidden: 1 });
    // A task of another meeting is neither counted nor listed, and no task is touched.
    expect(done.taskIds).not.toContain(ofOther);
    expect((await sqlAdmin<{ title: string }>('SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, open]))[0]?.title).toContain(EMAIL_PII);
    // Nothing is left to redact, and a second pass lists only the tasks of ITS items, never the ones of the first pass.
    const again = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(again.candidates).toEqual([]);
    const later = await task(`Nhắn ${EMAIL_PII} sau`, false);
    await item(meetingId, `Nhắn ${EMAIL_PII} sau`, later);
    const second = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const secondDone = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(second.candidates) });
    expect(secondDone.tasksKeepTitle).toBe(1);
    expect(secondDone.taskIds).toEqual([later]);
    expect(secondDone.tasksOpenable).toBe(1);
    expect(await redactAudit(meetingId)).toMatchObject({ tasksKeepTitle: 1, tasksKeepTitleHidden: 0 });
  });

  it('never counts or lists a task of another org, even one an item points at, and lists at most 20 while counting every one the recorder may open (#6090, #7725)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp nhiều việc' });
    const otherOrg = (await createOrg(runtime, asUser('outsider'), 'Org có việc')).orgId;
    const foreign = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [otherOrg, foreign, `Việc nước ngoài ${EMAIL_PII}`]);
    const mine: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const taskId = randomUUID();
      mine.push(taskId);
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [orgId, taskId, `Việc ${i} ${EMAIL_PII}`]);
      await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, task_id) VALUES ($1, $2, $3, $4, 'draft', 'accepted', $5)`, [orgId, randomUUID(), meetingId, `Việc ${i} ${EMAIL_PII}`, taskId]);
    }
    // An item of this org that names a task of another org: the other org's row is invisible to this context, so it is excluded from the answer and recorded in audit only.
    await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, task_id) VALUES ($1, $2, $3, $4, 'draft', 'accepted', $5)`, [orgId, randomUUID(), meetingId, `Việc lạ ${EMAIL_PII}`, foreign]);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(scan.candidates) });
    // Twenty are listed, all twenty-two of this org's are counted and openable, and the foreign one goes to audit only.
    expect(done.tasksKeepTitle).toBe(22);
    expect(done.taskIds).toHaveLength(20);
    expect(done.tasksOpenable).toBe(22);
    expect(done.taskIds.every((id) => mine.includes(id))).toBe(true);
    expect(JSON.stringify(done)).not.toContain(foreign);
    expect(JSON.stringify(done)).not.toContain('Hidden');
    expect(await redactAudit(meetingId)).toMatchObject({ tasksKeepTitle: 22, tasksKeepTitleHidden: 1 });
  });

  it('returns zero kept-title tasks when the only kept-title task is in a private project the recorder cannot open (#7725)', async () => {
    const meetingId = await seedMeeting({ title: 'Họp chỉ có việc dự án riêng' });
    const project = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án kín', 'private', $2, $2) RETURNING id`, [orgId, users.owner]))[0]?.id as string;
    const hidden = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', 'todo')`, [orgId, hidden, `Gọi lại ${PHONE_PII}`]);
    await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`, [orgId, project, hidden, users.owner]);
    await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, task_id) VALUES ($1, $2, $3, $4, 'draft', 'accepted', $5)`, [orgId, randomUUID(), meetingId, `Gọi lại ${PHONE_PII}`, hidden]);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(scan.candidates) });
    expect(done.tasksKeepTitle).toBe(0);
    expect(done.tasksOpenable).toBe(0);
    expect(done.taskIds).toEqual([]);
    expect(JSON.stringify(done)).not.toContain(hidden);
    expect(JSON.stringify(done)).not.toContain('Hidden');
    expect(await redactAudit(meetingId)).toMatchObject({ tasksKeepTitle: 0, tasksKeepTitleHidden: 1 });
  });

  // The two definers behind the accepted-item redaction (#6071), called directly under a user context (the sealed context the Runtime enters), so each guard is pinned on its own and not only behind the
  // command's checks: recorder only, accepted draft items only, a stale stamp, a span the detector does not report, and the fixed marks.
  type DefinerOutcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };
  // The sealed context lasts one transaction: enter it, make the call and commit in the same one (the commit lets the checks read the rows on another connection); a refusal rolls back.
  const asDefiner = async (who: string, text: string, params: unknown[]): Promise<DefinerOutcome> =>
    admin(async (c) => {
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(users[who] as string, orgId)]);
        const rows = (await c.query(text, params)).rows;
        await c.query('COMMIT');
        return { ok: true as const, value: rows };
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {});
        const e = error as { code?: string; message?: string };
        return { ok: false as const, code: e.code ?? '', message: e.message ?? '' };
      }
    });
  const lockOf = (who: string, meetingId: string, ids: string[]) => asDefiner(who, 'SELECT item_id, item_updated_at FROM ludy_meetings.action_item_redact_lock($1::uuid, $2::uuid[])', [meetingId, ids]);
  const writeOf = (who: string, meetingId: string, ids: string[], stamps: string[], spans: unknown) =>
    asDefiner(who, 'SELECT ludy_meetings.action_item_redact_write($1::uuid, $2::uuid[], $3::timestamptz[], $4::jsonb) AS n', [meetingId, ids, stamps, JSON.stringify(spans)]);
  const itemRow = async (id: string) =>
    (
      await sqlAdmin<{ title: string; who_drafted: string; when_drafted: string; status: string; stage: string; task_id: string | null; flags: unknown; v: string }>(
        `SELECT title, who_drafted, when_drafted, status, stage, task_id, flags, pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2`,
        [orgId, id],
      )
    )[0]!;

  it('the accepted-item definers: recorder only, accepted draft items only, a stale stamp or a span the detector does not report is refused and nothing is written (#6071)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có việc đã nhận, gọi trực tiếp' });
    const otherMeeting = await seedMeeting({ readers: ['attendee'], title: 'Họp khác' });
    const mk = async (meeting: string, stage: 'draft' | 'published', status: 'suggested' | 'accepted', title: string, who = 'Anh Hùng', when = 'thứ Sáu') => {
      const id = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [orgId, id, meeting, title, who, when, stage, status]);
      return id;
    };
    const accepted = await mk(meetingId, 'draft', 'accepted', `Gọi ${PHONE_PII} nhé`, `Anh ${WHO_EMAIL}`);
    const suggested = await mk(meetingId, 'draft', 'suggested', `Gọi ${PHONE_PII} nhé`);
    const published = await mk(meetingId, 'published', 'accepted', `Gọi ${PHONE_PII} nhé`);
    const elsewhere = await mk(otherMeeting, 'draft', 'accepted', `Gọi ${PHONE_PII} nhé`);

    // The lock: the recorder gets the accepted draft item of the meeting, with its stamp and no text; no one else gets anything.
    const locked = await lockOf('recorder', meetingId, [accepted, suggested, published, elsewhere]);
    expect(locked.ok && (locked.value as Array<{ item_id: string }>).map((r) => r.item_id)).toEqual([accepted]);
    const stamp = (await itemRow(accepted)).v;
    expect(Object.keys((locked as { value: Array<Record<string, unknown>> }).value[0]!).sort()).toEqual(['item_id', 'item_updated_at']);
    for (const who of ['attendee', 'viewer', 'admin']) {
      expect(await lockOf(who, meetingId, [accepted])).toMatchObject({ ok: false, code: '42501' });
    }

    const phone = surfacePick(await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId }), accepted, 'action_item.title');
    const who = surfacePick(await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId }), accepted, 'action_item.who_drafted');
    const good = { [accepted]: { title: [{ start: phone.startPos, kind: phone.kind }], who_drafted: [{ start: who.startPos, kind: who.kind }] } };
    const before = await itemRow(accepted);
    const refused = async (label: string, outcome: Promise<DefinerOutcome>, message: string, code?: string) => {
      const o = await outcome;
      expect(o, label).toMatchObject({ ok: false, message: expect.stringContaining(message) });
      if (code) expect(o, label).toMatchObject({ code });
      expect(await itemRow(accepted), `${label}: nothing written`).toEqual(before);
    };
    // Who: not the recorder.
    for (const w of ['attendee', 'viewer', 'admin']) await refused(`as ${w}`, writeOf(w, meetingId, [accepted], [stamp], good), 'MEETINGS_FORBIDDEN', '42501');
    // The stamp: the text changed since it was reviewed (any other instant).
    await refused('stale stamp', writeOf('recorder', meetingId, [accepted], ['2020-01-01T00:00:00.000000Z'], good), 'REDACTION_STALE');
    // The ids: a suggested item, a published item and another meeting's item are not accepted draft items of this meeting, so the whole call is refused.
    for (const [label, id] of [['suggested', suggested], ['published', published], ['another meeting', elsewhere]] as const) {
      await refused(`${label} item`, writeOf('recorder', meetingId, [accepted, id], [stamp, stamp], { ...good, [id]: { title: [{ start: phone.startPos, kind: phone.kind }] } }), 'REDACTION_STALE');
    }
    // The spans: not where the detector reports a value, another kind, an unknown kind or field, a key that carries text, no span, a span of an id that was not given.
    const mismatch = (label: string, spans: unknown, ids: string[] = [accepted], stamps: string[] = [stamp]) => refused(label, writeOf('recorder', meetingId, ids, stamps, spans), 'REDACTION_SPAN_MISMATCH', '22023');
    await mismatch('start off by one', { [accepted]: { title: [{ start: phone.startPos + 1, kind: phone.kind }] } });
    await mismatch('another kind', { [accepted]: { title: [{ start: phone.startPos, kind: 'email' }] } });
    await mismatch('unknown kind', { [accepted]: { title: [{ start: phone.startPos, kind: 'iban' }] } });
    await mismatch('unknown field', { [accepted]: { owner: [{ start: 1, kind: 'phone' }] } });
    await mismatch('a key that carries text', { [accepted]: { title: [{ start: phone.startPos, kind: phone.kind, text: '[x]' }] } });
    await mismatch('an empty list', { [accepted]: { title: [] } });
    await mismatch('a start that is not a number', { [accepted]: { title: [{ start: '1', kind: phone.kind }] } });
    await mismatch('no spans for the id', {});
    await mismatch('an item with no field', { [accepted]: {} });
    await mismatch('spans of an id not given', { ...good, [suggested]: { title: [{ start: 1, kind: 'phone' }] } });
    await mismatch('the same id twice', good, [accepted, accepted], [stamp, stamp]);
    // The cap of the contract (REDACTION_SELECTIONS_MAX): more ids, or more spans in all, than the command may hold is refused by the definer too.
    const many = Array.from({ length: REDACTION_SELECTIONS_MAX + 1 }, () => randomUUID());
    await mismatch('more ids than the cap', Object.fromEntries(many.map((id) => [id, { title: [{ start: 1, kind: 'phone' }] }])), many, many.map(() => stamp));
    await mismatch('more spans than the cap in one item', { [accepted]: { title: Array.from({ length: REDACTION_SELECTIONS_MAX + 1 }, () => ({ start: phone.startPos, kind: phone.kind })) } });
    await mismatch('stamps of another length', good, [accepted], [stamp, stamp]);
    await mismatch('spans that are not an object', [good]);

    // The positive control: the right call writes the marks and nothing else (status, task, stage and flags stay), and moves the stamp.
    const done = await writeOf('recorder', meetingId, [accepted], [stamp], good);
    expect(done).toMatchObject({ ok: true, value: [{ n: 1 }] });
    const after = await itemRow(accepted);
    expect(after.title).toBe(`Gọi ${REDACTION_MARK_BY_KIND.phone} nhé`);
    expect(after.who_drafted).toBe(`Anh ${REDACTION_MARK_BY_KIND.email}`);
    expect(after.when_drafted).toBe(before.when_drafted);
    expect({ status: after.status, stage: after.stage, task_id: after.task_id, flags: after.flags }).toEqual({ status: before.status, stage: before.stage, task_id: before.task_id, flags: before.flags });
    expect(after.v).not.toBe(before.v);
    // The other items of the call's meeting and the other meeting's item were never touched.
    for (const id of [suggested, published, elsewhere]) expect((await itemRow(id)).title).toContain(PHONE_PII);
    // The same call again is stale (the stamp moved).
    expect(await writeOf('recorder', meetingId, [accepted], [stamp], good)).toMatchObject({ ok: false, message: expect.stringContaining('REDACTION_STALE') });
  });

  // The publish moves the items the recorder accepted in the draft through one recorder-only definer (#7522): the tenant role's update policy covers suggested items only and stays so.
  it('the accepted-item publish definer: recorder only, accepted draft items of the meeting only, a tainted one refuses the whole call, and it returns ids and nothing else (#7522)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp công bố việc đã nhận' });
    const otherMeeting = await seedMeeting({ readers: ['attendee'], title: 'Họp khác' });
    const mk = async (meeting: string, stage: 'draft' | 'published', status: 'suggested' | 'accepted', title: string, tainted = false) => {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, status, tainted) VALUES ($1, $2, $3, $4, 'Anh Hùng', 'thứ Sáu', $5, $6, $7)`,
        [orgId, id, meeting, title, stage, status, tainted],
      );
      return id;
    };
    const publishOf = (who: string, meeting: string) => asDefiner(who, 'SELECT item_id FROM ludy_meetings.action_item_publish_accepted($1::uuid)', [meeting]);
    const accepted = await mk(meetingId, 'draft', 'accepted', 'Gửi báo giá tuần này');
    const acceptedToo = await mk(meetingId, 'draft', 'accepted', 'Chốt lịch giao hàng');
    const suggested = await mk(meetingId, 'draft', 'suggested', 'Việc còn đang gợi ý');
    const published = await mk(meetingId, 'published', 'accepted', 'Việc đã công bố từ trước');
    const elsewhere = await mk(otherMeeting, 'draft', 'accepted', 'Việc của họp khác');
    const snapshot = async () => Object.fromEntries(await Promise.all([accepted, acceptedToo, suggested, published, elsewhere].map(async (id) => [id, await itemRow(id)] as const)));
    const before = await snapshot();

    // Who: not the recorder (a reader, a viewer, an admin, the owner). Refused, and nothing moved.
    for (const who of ['attendee', 'viewer', 'admin', 'owner']) {
      expect(await publishOf(who, meetingId), `as ${who}`).toMatchObject({ ok: false, code: '42501', message: expect.stringContaining('MEETINGS_FORBIDDEN') });
    }
    expect(await snapshot()).toEqual(before);

    // A tainted accepted item (the model's text the recorder has not read) refuses the whole call: none of the others moves either.
    const unread = await mk(meetingId, 'draft', 'accepted', 'Việc do Vy viết, chưa đọc', true);
    expect(await publishOf('recorder', meetingId)).toMatchObject({ ok: false, message: expect.stringContaining('MEETINGS_DRAFT_NOT_REVIEWED') });
    expect((await snapshot())[accepted]).toEqual(before[accepted]);
    expect((await itemRow(unread)).stage).toBe('draft');
    await sqlAdmin('DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, unread]);

    // The recorder: the accepted draft items of this meeting move to published, the call returns their ids and no other column, and nothing else of them changes.
    const done = await publishOf('recorder', meetingId);
    expect(done.ok).toBe(true);
    const rows = (done as { value: Array<Record<string, unknown>> }).value;
    expect(rows.map((r) => Object.keys(r))).toEqual([['item_id'], ['item_id']]);
    expect(rows.map((r) => r.item_id).sort()).toEqual([accepted, acceptedToo].sort());
    const after = await snapshot();
    for (const id of [accepted, acceptedToo]) {
      expect(after[id]).toMatchObject({ stage: 'published', status: 'accepted', title: before[id]!.title, task_id: before[id]!.task_id, flags: before[id]!.flags });
    }
    // The suggested item, the item already published and the other meeting's item were not touched.
    for (const id of [suggested, published, elsewhere]) expect(after[id]).toEqual(before[id]);
    // Again: nothing left to move, and no error.
    expect(await publishOf('recorder', meetingId)).toMatchObject({ ok: true, value: [] });

    // Other contexts the definer refuses (#7522): a user of another org (in their own org, naming this org's meeting), and a context that is no user (the system context of this org).
    const lateItem = await mk(meetingId, 'draft', 'accepted', 'Việc nhận sau khi đã công bố');
    const foreignOrg = (await sqlAdmin<{ org_id: string }>('SELECT org_id FROM ludy_kernel.tenant_member WHERE user_id = $1 ORDER BY org_id LIMIT 1', [users.outsider]))[0]?.org_id;
    expect(foreignOrg).toBeDefined();
    const inContext = async (enter: (c: pg.Client) => Promise<void>): Promise<DefinerOutcome> =>
      admin(async (c) => {
        try {
          await c.query('BEGIN');
          await enter(c);
          const rows = (await c.query('SELECT item_id FROM ludy_meetings.action_item_publish_accepted($1::uuid)', [meetingId])).rows;
          await c.query('COMMIT');
          return { ok: true as const, value: rows };
        } catch (error) {
          await c.query('ROLLBACK').catch(() => {});
          const e = error as { code?: string; message?: string };
          return { ok: false as const, code: e.code ?? '', message: e.message ?? '' };
        }
      });
    expect(await inContext((c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [foreignOrg, contextToken(users.outsider as string, foreignOrg as string)]).then(() => undefined))).toMatchObject({ ok: false, code: '42501' });
    expect(await inContext((c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]).then(() => undefined))).toMatchObject({ ok: false, code: '42501' });
    expect((await itemRow(lateItem)).stage).toBe('draft');
    // Not PUBLIC, and not anon or authenticated where such roles exist, may execute it (the migration revokes it from PUBLIC and every other ludy_* role, and grants it to the tenant role and the app login).
    const grants = await sqlAdmin<{ who: string; may: boolean }>(
      `SELECT 'public' AS who, pg_catalog.has_function_privilege('public', 'ludy_meetings.action_item_publish_accepted(uuid)', 'EXECUTE') AS may
       UNION ALL
       SELECT r.rolname, pg_catalog.has_function_privilege(r.oid, 'ludy_meetings.action_item_publish_accepted(uuid)', 'EXECUTE')
         FROM pg_catalog.pg_roles r
        WHERE r.rolname IN ('anon', 'authenticated')`,
    );
    expect(grants.filter((g) => g.may).map((g) => g.who)).toEqual([]);
  });

  it('the accepted-item write puts exactly the fixed mark of each kind, the five of the contract (#6071)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp năm loại thông tin' });
    const texts: Record<string, string> = {
      email: `Gửi ${EMAIL_PII} bản chốt`,
      phone: `Gọi ${PHONE_PII} nhé`,
      national_id: `CCCD người đại diện: ${CCCD_PII}`,
      tax_code: `Xuất hóa đơn theo MST ${TAX_PII}`,
      bank_account: `Chuyển khoản STK ${BANK_PII}`,
    };
    const ids: Record<string, string> = {};
    for (const [kind, title] of Object.entries(texts)) {
      ids[kind] = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status) VALUES ($1, $2, $3, $4, 'draft', 'accepted')`, [orgId, ids[kind], meetingId, title]);
    }
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(scan.candidates.map((c) => c.kind).sort()).toEqual(Object.keys(texts).sort());
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(scan.candidates) });
    expect(done.redactedCount).toBe(5);
    // The whole title of each, not a part: the text around the value is untouched and the mark is exactly the contract's.
    const expectedTitle: Record<string, string> = {
      email: `Gửi ${REDACTION_MARK_BY_KIND.email} bản chốt`,
      phone: `Gọi ${REDACTION_MARK_BY_KIND.phone} nhé`,
      national_id: `CCCD người đại diện: ${REDACTION_MARK_BY_KIND.national_id}`,
      tax_code: `Xuất hóa đơn theo MST ${REDACTION_MARK_BY_KIND.tax_code}`,
      bank_account: `Chuyển khoản STK ${REDACTION_MARK_BY_KIND.bank_account}`,
    };
    for (const [kind, id] of Object.entries(ids)) {
      const row = await itemRow(id);
      expect(row.title, kind).toBe(expectedTitle[kind]);
      expect(row.title, kind).not.toMatch(/\d{8}|@/);
    }
  });

  // The place and the recorder's rough notes (#6039): text the recorder typed that is read back (the place on the biên bản, the notes by the next minutes-from-notes run), so a value redacted from the
  // transcript must not stay there while the screen says it is done.
  const surfaceOf = (scan: TranscriptRedactCandidates, surface: string) => scan.candidates.filter((c) => c.surface === surface);

  it('lists the place and the rough notes as candidates, redacts them (after a publish too), and leaves another meeting alone (#6039)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có địa điểm và ghi chú' });
    const otherId = await seedMeeting({ readers: ['attendee'], title: 'Họp khác có địa điểm và ghi chú' });
    for (const id of [meetingId, otherId]) {
      await exec('recorder', 'meetings.meeting.set_place', { meetingId: id, place: `Quán Hạnh Phúc, gọi ${PHONE_PII}` });
    }
    const saved = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: `Khách ${EMAIL_PII} muốn giảm giá` });
    await exec('recorder', 'meetings.notes.save', { meetingId: otherId, body: `Khách ${EMAIL_PII} muốn giảm giá` });

    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(surfaceOf(scan, 'meeting.place').map((c) => c.matchText)).toEqual([PHONE_PII]);
    expect(surfaceOf(scan, 'meeting_note.body').map((c) => c.matchText)).toEqual([EMAIL_PII]);
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', {
      meetingId,
      confirmed: true,
      items: itemsOf([...surfaceOf(scan, 'meeting.place'), ...surfaceOf(scan, 'meeting_note.body')]),
    });
    expect(done.redactedCount).toBe(2);

    const place = await sqlAdmin<{ place: string }>('SELECT place FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
    expect(place[0]?.place).toBe(`Quán Hạnh Phúc, gọi ${REDACTION_MARK_BY_KIND.phone}`);
    const note = await sqlAdmin<{ body: string }>('SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(note[0]?.body).toBe(`Khách ${REDACTION_MARK_BY_KIND.email} muốn giảm giá`);
    // The other meeting's place and notes are untouched.
    const otherPlace = await sqlAdmin<{ place: string }>('SELECT place FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, otherId]);
    expect(otherPlace[0]?.place).toContain(PHONE_PII);
    const otherNote = await sqlAdmin<{ body: string }>('SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2', [orgId, otherId]);
    expect(otherNote[0]?.body).toContain(EMAIL_PII);
    // An editor opened before the redaction cannot put the old notes back: its stamp is out of date.
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: `Khách ${EMAIL_PII} muốn giảm giá`, basedOn: saved.updatedAt }))).toBe('NOTES_STALE');
    expect((await sqlAdmin<{ body: string }>('SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]))[0]?.body).not.toContain(EMAIL_PII);
    // Nothing is left to list for them, and the audit row holds ids and counts, never the values.
    const again = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(again.candidates.filter((c) => c.surface === 'meeting.place' || c.surface === 'meeting_note.body')).toEqual([]);
    const audit = await sqlAdmin<{ rows: string; values: string }>(
      `SELECT count(*)::text AS rows, count(*) FILTER (WHERE audit_event::text LIKE $3)::text AS values
       FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.redact' AND audit_event::text LIKE $2`,
      [orgId, `%${meetingId}%`, `%${EMAIL_PII.split('@')[0]}%`],
    );
    expect(Number(audit[0]?.rows)).toBe(1);
    expect(Number(audit[0]?.values)).toBe(0);

    // The place is not a published row: once the minutes are shared it can still be redacted (the title cannot).
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: 'Tóm tắt buổi họp', decisions: [] });
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: `Gặp ở số ${TITLE_PHONE}` });
    const published = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    expect(published.titleEditable).toBe(false);
    expect(surfaceOf(published, 'meeting.place').map((c) => c.matchText)).toEqual([TITLE_PHONE]);
    await exec('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(surfaceOf(published, 'meeting.place')) });
    expect((await sqlAdmin<{ place: string }>('SELECT place FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]))[0]?.place).toBe(`Gặp ở số ${REDACTION_MARK_BY_KIND.phone}`);
  });

  it('refuses a stale place, a place that is gone, a note of another meeting and a place named under another id, and writes nothing (#6039)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'] });
    const otherId = await seedMeeting({ readers: ['attendee'] });
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: `Phòng họp, gọi ${PHONE_PII}` });
    await exec('recorder', 'meetings.notes.save', { meetingId: otherId, body: `Gọi ${PHONE_PII} nhé` });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const place = surfaceOf(scan, 'meeting.place')[0]!;
    const otherScan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: otherId });
    const otherNote = surfaceOf(otherScan, 'meeting_note.body')[0]!;
    const redact = (items: unknown[]) => refuses(exec('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items }));
    // A note of another meeting is not found among this meeting's rows.
    expect(await redact(itemsOf([otherNote]))).toBe('REDACTION_STALE');
    // A place named under another meeting's id.
    expect(await redact([{ ...itemsOf([place])[0]!, targetId: otherId }])).toBe('REDACTION_STALE');
    // The place changed after the scan: the old stamp is refused, and a cleared place is stale too.
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: `Phòng họp khác, gọi ${PHONE_PII}` });
    expect(await redact(itemsOf([place]))).toBe('REDACTION_STALE');
    const fresh = surfaceOf(await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId }), 'meeting.place')[0]!;
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: null });
    expect(await redact(itemsOf([fresh]))).toBe('REDACTION_STALE');
    expect((await sqlAdmin<{ body: string }>('SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2', [orgId, otherId]))[0]?.body).toContain(PHONE_PII);
  });

  // Labels saved before the digit rule was tightened can hold a number the scan finds, and every reader of the meeting reads them (#6039): the scan lists them and a confirmed one comes back redacted, at the same place
  // in the list, as a new row (a label is never edited). A redacted text that is another label of the meeting is not put back twice.
  it('lists a label saved under the old rule that holds a number, replaces it with the redacted text at the same place, and keeps the others (#6039)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp có nhãn cũ' });
    const label = (text: string) => sqlAdmin<{ id: string }>('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4) RETURNING id', [orgId, meetingId, text, users.recorder]);
    await label('Khách Hưng Phát');
    const old = (await label('Gọi +84 (912) 345 678'))[0]!.id;
    await label('Quý 4');
    const labels = async (who: string) => (await query<{ labels: Array<{ id: string; label: string }> }>(who, 'meetings.label.list', { meetingId })).labels;
    expect((await labels('attendee')).map((l) => l.label)).toEqual(['Khách Hưng Phát', 'Gọi +84 (912) 345 678', 'Quý 4']);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const found = surfaceOf(scan, 'meeting_label.label');
    expect(found.map((c) => `${c.targetId === old}:${c.kind}`)).toEqual(['true:phone']);
    const done = await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(found) });
    expect(done.redactedCount).toBe(1);
    // The reader reads the redacted label in the same place, and the other labels are as they were.
    expect((await labels('attendee')).map((l) => l.label)).toEqual(['Khách Hưng Phát', `Gọi ${REDACTION_MARK_BY_KIND.phone}`, 'Quý 4']);
    expect((await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId })).candidates.filter((c) => c.surface === 'meeting_label.label')).toEqual([]);
    // The old label is gone (its row was replaced), so the same selection is stale.
    expect(await refuses(exec('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(found) }))).toBe('REDACTION_STALE');
    // A redacted text that is already a label of the meeting (the same in any case) is kept once.
    const other = await seedMeeting({ readers: ['attendee'], title: 'Họp có hai nhãn gần giống' });
    const put = (text: string) => sqlAdmin('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4)', [orgId, other, text, users.recorder]);
    await put(`gọi ${REDACTION_MARK_BY_KIND.phone}`);
    await put('Gọi +84 (912) 345 678');
    const scanOther = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: other });
    await exec('recorder', 'meetings.transcript.redact', { meetingId: other, confirmed: true, items: itemsOf(surfaceOf(scanOther, 'meeting_label.label')) });
    const left = await sqlAdmin<{ label: string }>('SELECT label FROM ludy_meetings.meeting_label WHERE org_id = $1 AND meeting_id = $2', [orgId, other]);
    expect(left.map((r) => r.label)).toEqual([`gọi ${REDACTION_MARK_BY_KIND.phone}`]);
  });

  // A label that an older or a manual write left decomposed (NFD) comes back composed (NFC) from a redaction, so the filter of the search, which compares it with the NFC text a member types, finds it (#12250).
  it('puts a redacted label back composed (NFC), finds it as the filter compares it, and leaves the labels it did not touch as they were (#12250)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp nhãn phân rã' });
    const label = (text: string) => sqlAdmin<{ id: string }>('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4) RETURNING id', [orgId, meetingId, text, users.recorder]);
    const composed = 'Khách Hưng'.normalize('NFC');
    const decomposed = composed.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    await label(`${decomposed} +84 (912) 345 678`);
    await label('Quý 4'.normalize('NFC'));
    const labels = async () => (await query<{ labels: Array<{ id: string; label: string }> }>('attendee', 'meetings.label.list', { meetingId })).labels.map((l) => l.label);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const found = surfaceOf(scan, 'meeting_label.label');
    expect(found.map((c) => c.kind)).toEqual(['phone']);
    await exec<TranscriptRedacted>('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(found) });
    // The redacted label is composed, in the same place, and the one the redaction did not touch is as it was.
    const typed = `${composed} ${REDACTION_MARK_BY_KIND.phone}`.normalize('NFC');
    expect(await labels()).toEqual([typed, 'Quý 4'.normalize('NFC')]);
    // The comparison of the search filter (`lower(label) = lower(typed text)`) finds it.
    const hit = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting_label l WHERE l.org_id = $1 AND l.meeting_id = $2 AND pg_catalog.lower(l.label) = pg_catalog.lower($3)', [orgId, meetingId, typed]);
    expect(hit[0]!.n).toBe('1');
  });

  // A refusal after the label was taken out must put it back: the whole redaction is one transaction, so a stale place in the same selection leaves the old label row (same id and text) in place (#6039).
  it('a refusal after a label was taken out leaves the label exactly as it was (a label with a stale place in one selection)', async () => {
    const meetingId = await seedMeeting({ readers: ['attendee'], title: 'Họp nhãn và địa điểm' });
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: `Phòng họp, gọi ${PHONE_PII}` });
    const oldLabel = (
      await sqlAdmin<{ id: string }>('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4) RETURNING id', [orgId, meetingId, 'Gọi +84 (912) 345 678', users.recorder])
    )[0]!.id;
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId });
    const picked = [...surfaceOf(scan, 'meeting.place'), ...surfaceOf(scan, 'meeting_label.label')];
    expect(picked.map((c) => c.surface).sort()).toEqual(['meeting.place', 'meeting_label.label']);
    // The place changes after the scan, so the place stamp is stale while the label's is still good.
    await exec('recorder', 'meetings.meeting.set_place', { meetingId, place: `Phòng họp khác, gọi ${PHONE_PII}` });
    expect(await refuses(exec('recorder', 'meetings.transcript.redact', { meetingId, confirmed: true, items: itemsOf(picked) }))).toBe('REDACTION_STALE');
    const rows = await sqlAdmin<{ id: string; label: string }>('SELECT id, label FROM ludy_meetings.meeting_label WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(rows).toEqual([{ id: oldLabel, label: 'Gọi +84 (912) 345 678' }]);
  });

  // A label saved from now on cannot hold what the scan finds: it refuses an "@" and seven digits across any separators. This pins that for the forms the scan reports, so a change to either side shows here
  // (the labels saved under the older rule are scanned, above).
  it('a label can hold nothing the scan finds: every form the scan reports is one a label refuses (#6039)', async () => {
    const forms = [
      EMAIL_PII,
      'ho.ten+nhom@ví-dụ.com.vn',
      PHONE_PII,
      '0912345678',
      '091.234.5678',
      '091-234-5678',
      '+84 912 345 678',
      '+84912345678',
      '(+84) 912 345 678',
      '+84 (912) 345 678',
      '+44 (20) 12345',
      '(+420) 12345 6',
      '0084 912 345 678',
      '024 3825 1234',
      '+1 415 555 0132',
      TAX_PII,
      '5900000018-001',
      'MST 5900000018',
      CCCD_PII,
      '079 091 001 234',
      BANK_PII,
      '1900 1234 5678 9012',
      'STK 12345678',
    ];
    let found = 0;
    for (const text of forms) {
      const hits = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.text_detect($1::text)', [text]);
      if (Number(hits[0]?.n) > 0) {
        found += 1;
        expect(labelProblem(text), `a label must refuse "${text}", which the scan reports`).not.toBeNull();
      }
    }
    // The control: most of these forms are reported, so the loop above is not vacuous.
    expect(found).toBeGreaterThanOrEqual(10);
  });
});
