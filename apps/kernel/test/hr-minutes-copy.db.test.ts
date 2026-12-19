// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C) DB integration tests on PostgreSQL 17:
// - O1 legal sign-off gate (locked default empty allowlist refuses switch & attach; test-approved
//   versions gate notice versions cleanly).
// - Recorder-only + owner/admin + attendees-visibility + published-only attach (never copies
//   transcripts, audio, or unpublished drafts).
// - Repeat attach confirmation guard.
// - HR reader vs non-HR meeting reader isolation, legal-entity scope, and cross-org isolation.
// - Id-only marker links on meetings and metadata-only source status tracking
//   (current -> republished -> redacted -> erased).
// - Independent retention & detach: meeting erasure preserves HR copy; candidate/employee erasure
//   blanks HR copy; detach & HR delete work while HR or Meetings app is toggled off (runsWhenOff).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  buildHrMinutesAttachCommands,
  buildHrMinutesAttachQueries,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  HR_MINUTES_COPY_NOTICE_VERSION,
  type HrMinutesCopyListResult,
  type HrMinutesCopyView,
  type MeetingsAttachHrResult,
  type MeetingsHrLinksResult,
  type MeetingsHrStatusResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { buildHrMinutesCopyCommands, hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  buildMeetingsHrAttachCommands,
  buildMeetingsHrAttachQueries,
  meetingsCommands,
  meetingsQueries,
} from '@ludy/mod-meetings';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const errCode = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (err: unknown) => (err as { code?: string }).code ?? 'ERR',
  );

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

suite('ADR-0063 Slice C HR minutes attach commands, isolation, and erasure (#5914)', () => {
  const dbName = `ludy_test_hr_min_c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let lockedRt: Runtime;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    const db = createDb(appPool);

    const opts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };

    // Default production wiring: frozen empty HR_MINUTES_APPROVED_NOTICE_VERSIONS.
    lockedRt = new Runtime(db, opts).register({
      commands: [...kernelCommands, ...hrCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...meetingsQueries],
    });

    // Unlocked O1 test wiring simulating lawyer sign-off for HR_MINUTES_COPY_NOTICE_VERSION.
    const approved = [HR_MINUTES_COPY_NOTICE_VERSION];
    const overrideCmds = new Set([
      'kernel.org.set_hr_minutes_attach',
      'hr.minutes_copy.create',
      'hr.minutes_copy.delete',
      'meetings.minutes.attach_hr',
      'meetings.minutes.detach_hr',
    ]);
    const overrideQueries = new Set([
      'kernel.org.hr_minutes_attach.get',
      'meetings.minutes.hr_links',
      'meetings.minutes.hr_status',
    ]);
    const baseKernelQueries = kernelQueries({ inboundDomain: null });
    rt = new Runtime(db, opts).register({
      commands: [
        ...kernelCommands.filter((c) => !overrideCmds.has(c.name)),
        ...buildHrMinutesAttachCommands(approved),
        ...hrCommands.filter((c) => !overrideCmds.has(c.name)),
        ...buildHrMinutesCopyCommands(approved),
        ...meetingsCommands.filter((c) => !overrideCmds.has(c.name)),
        ...buildMeetingsHrAttachCommands(approved),
      ],
      queries: [
        ...baseKernelQueries.filter((q) => !overrideQueries.has(q.name)),
        ...buildHrMinutesAttachQueries(approved),
        ...hrQueries.filter((q) => !overrideQueries.has(q.name)),
        ...meetingsQueries.filter((q) => !overrideQueries.has(q.name)),
        ...buildMeetingsHrAttachQueries(approved),
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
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
      upsertIdentity(db, {
        issuer: 'slice-c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@slicec.test`,
        name: `${role} ${tag}`,
      });
    const owner = await person('owner');
    const adminRecorder = await person('admin-rec');
    const scopedMember = await person('scoped-member');
    const memberRecorder = await person('member-rec');
    const attendee = await person('attendee');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'viewer')`,
      [orgId, adminRecorder, scopedMember, memberRecorder, attendee, viewer],
    );
    const { rows: entities } = await adminPool.query<{ id: string }>(
      `SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
      [orgId],
    );
    const defaultEntity = entities[0]!.id;
    const branchEntity = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, kind, name, is_default, created_by)
       VALUES ($1, $2, 'branch', 'Branch Two', false, $3)`,
      [orgId, branchEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgId, scopedMember, branchEntity, owner],
    );

    return { orgId, owner, adminRecorder, scopedMember, memberRecorder, attendee, viewer, defaultEntity, branchEntity };
  }

  async function seedMeeting(
    orgId: string,
    recorderId: string,
    attendeeId: string,
    opts: {
      visibility?: 'attendees' | 'org';
      publishedSummary?: string | null;
      publishedDecisions?: string[];
      publishedItem?: string | null;
      draftItem?: string | null;
      transcriptText?: string | null;
    } = {},
  ): Promise<string> {
    const meetingId = randomUUID();
    const visibility = opts.visibility ?? 'attendees';
    await adminPool.query(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, recorder_user_id, visibility, title, language,
         consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
         audio_retention_date, text_retention_date
       ) VALUES (
         $1, $2, $3, $4, 'Interview Meeting', 'vi',
         'told_at_start', $3, now(), '2026-04-v1',
         current_date + 20, current_date + 365
       )`,
      [orgId, meetingId, recorderId, visibility],
    );
    await adminPool.query(
      `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id)
       VALUES ($1, $2, $3, $4)`,
      [orgId, randomUUID(), meetingId, attendeeId],
    );
    if (opts.publishedSummary !== null) {
      await adminPool.query(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, $3, $4::jsonb, 'meetings.summary', 'published')`,
        [orgId, meetingId, opts.publishedSummary ?? 'Published summary', JSON.stringify(opts.publishedDecisions ?? ['Approve offer'])],
      );
    } else {
      await adminPool.query(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, 'Unpublished draft only', '["Draft decision"]'::jsonb, 'manual', 'draft')`,
        [orgId, meetingId],
      );
    }
    if (opts.publishedItem !== null) {
      await adminPool.query(
        `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds)
         VALUES ($1, $2, $3, 'HR Lead', 'Friday', 'published', 5)`,
        [orgId, meetingId, opts.publishedItem ?? 'Send offer letter'],
      );
    }
    if (opts.draftItem) {
      await adminPool.query(
        `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds)
         VALUES ($1, $2, $3, 'Hidden', 'Never', 'draft', 8)`,
        [orgId, meetingId, opts.draftItem],
      );
    }
    if (opts.transcriptText) {
      await adminPool.query(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         VALUES ($1, $2, $3, 0, 10, 'Candidate', $4, 'published')`,
        [orgId, randomUUID(), meetingId, opts.transcriptText],
      );
    }
    return meetingId;
  }

  it('locks O1 by default, gates attach rules strictly, isolates HR vs meeting readers, tracks source status, and handles detach + erasure', async () => {
    expect(HR_MINUTES_APPROVED_NOTICE_VERSIONS).toEqual([]);
    const o1 = await seedOrg('c1');
    const o2 = await seedOrg('c2');

    const candidateId = randomUUID();
    const branchCandidateId = randomUUID();
    const employeeId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, display_name, email, stage)
       VALUES ($1, $2, $3, 'Nguyen Thi Mai', 'mai@slicec.example', 'rejected'),
              ($1, $4, $5, 'Branch Candidate', 'branch@slicec.example', 'screening')`,
      [o1.orgId, candidateId, o1.defaultEntity, branchCandidateId, o1.branchEntity],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on)
       VALUES ($1, $2, $3, 'Pham Van Cuong', 'ended', '2015-01-01')`,
      [o1.orgId, employeeId, o1.defaultEntity],
    );

    const lockedState = await lockedRt.query<{ enabled: boolean; legalSignOffReady: boolean }>(
      'kernel.org.hr_minutes_attach.get',
      {},
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(lockedState).toEqual({ enabled: false, legalSignOffReady: false });

    // 1. Default locked runtime refuses both turning switch on and direct/attach calls.
    expect(
      await errCode(
        lockedRt.execute('kernel.org.set_hr_minutes_attach', { enabled: true }, { actor: asUser(o1.owner), orgId: o1.orgId }),
      ),
    ).toBe('HR_MINUTES_LEGAL_SIGNOFF_MISSING');

    const interviewMeeting = await seedMeeting(o1.orgId, o1.adminRecorder, o1.attendee, {
      publishedSummary: 'Strong engineering fundamentals.',
      publishedDecisions: ['Proceed to final offer'],
      publishedItem: 'Prepare offer packet',
      draftItem: 'SECRET DRAFT ACTION',
      transcriptText: 'SECRET VERBATIM TRANSCRIPT',
    });

    expect(
      await errCode(
        lockedRt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: interviewMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_LEGAL_SIGNOFF_MISSING');

    // 2. With O1 unlocked in test runtime: switch starts OFF and refuses attach until owner/admin enables it.
    expect(
      await rt.query('kernel.org.hr_minutes_attach.get', {}, { actor: asUser(o1.owner), orgId: o1.orgId }),
    ).toEqual({ enabled: false, legalSignOffReady: true });

    expect(
      await errCode(
        rt.execute(
          'kernel.org.set_hr_minutes_attach',
          { enabled: true },
          { actor: asUser(o1.memberRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('FORBIDDEN');

    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: interviewMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_OFF');

    // Enable setting as owner.
    expect(
      await rt.execute('kernel.org.set_hr_minutes_attach', { enabled: true }, { actor: asUser(o1.owner), orgId: o1.orgId }),
    ).toEqual({ enabled: true, legalSignOffReady: true });

    // 3. Refusal rules: unapproved notice version, org visibility, non-recorder owner, member recorder, unpublished.
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: interviewMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: 'unapproved-v0',
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_LEGAL_SIGNOFF_MISSING');

    // Non-attendee owner cannot even see an attendees-only meeting (RLS fail-closed: MEETING_NOT_FOUND).
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: interviewMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.owner), orgId: o1.orgId },
        ),
      ),
    ).toBe('MEETING_NOT_FOUND');

    // Non-recorder owner who IS an attendee still cannot attach someone else's meeting (FORBIDDEN).
    const ownerAttendeeMeeting = await seedMeeting(o1.orgId, o1.adminRecorder, o1.owner, {
      publishedSummary: 'Owner attended but did not record',
    });
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: ownerAttendeeMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.owner), orgId: o1.orgId },
        ),
      ),
    ).toBe('FORBIDDEN');

    // Member recorder cannot attach to HR.
    const memberMeeting = await seedMeeting(o1.orgId, o1.memberRecorder, o1.attendee, {
      publishedSummary: 'Member recorded',
    });
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: memberMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.memberRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('FORBIDDEN');

    // Org-visible meeting refused.
    const orgVisibleMeeting = await seedMeeting(o1.orgId, o1.adminRecorder, o1.attendee, {
      visibility: 'org',
      publishedSummary: 'Org wide',
    });
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: orgVisibleMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_MEETING_VISIBILITY');

    // Draft-only meeting refused.
    const unpublishedMeeting = await seedMeeting(o1.orgId, o1.adminRecorder, o1.attendee, {
      publishedSummary: null,
    });
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: unpublishedMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'told_at_start',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('MINUTES_NOT_PUBLISHED');

    // 4. Valid attach for candidate: copies ONLY published summary/decisions/action items + provenance + consent.
    const attachRes = await rt.execute<{ copyId: string; linkId: string; replaced: boolean }>(
      'meetings.minutes.attach_hr',
      {
        meetingId: interviewMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'in_writing',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Nguyen Thi Mai',
        confirmed: true,
      },
      { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
    );
    expect(attachRes.replaced).toBe(false);

    // Repeat attach without confirmRepeat refuses.
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.attach_hr',
          {
            meetingId: interviewMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'in_writing',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Nguyen Thi Mai',
            confirmed: true,
          },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_ALREADY_ATTACHED');

    // Repeat attach with confirmRepeat succeeds and replaces cleanly.
    const repeatRes = await rt.execute<{ copyId: string; linkId: string; replaced: boolean }>(
      'meetings.minutes.attach_hr',
      {
        meetingId: interviewMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Nguyen Thi Mai',
        confirmed: true,
        confirmRepeat: true,
      },
      { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
    );
    expect(repeatRes.replaced).toBe(true);

    // 5. Isolation: HR owner reads copy (without secret draft/transcript); scopedAdmin only sees branch;
    // meeting attendee, viewer, and cross-org user cannot see HR copy or meeting hr_links.
    const candList = await rt.query<HrMinutesCopyListResult>(
      'hr.minutes_copy.list',
      { candidateId },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(candList.items).toHaveLength(1);
    const copy = candList.items[0]!;
    expect(copy.id).toBe(repeatRes.copyId);
    expect(copy.summary).toBe('Strong engineering fundamentals.');
    expect(copy.decisions).toEqual(['Proceed to final offer']);
    expect(copy.actionItems).toEqual([{ title: 'Prepare offer packet', who: 'HR Lead', when: 'Friday' }]);
    expect(JSON.stringify(copy)).not.toContain('SECRET DRAFT ACTION');
    expect(JSON.stringify(copy)).not.toContain('SECRET VERBATIM TRANSCRIPT');
    expect(copy.feature).toBe('meetings.summary');
    expect(copy.consentMethod).toBe('told_at_start');
    expect(copy.consentConfirmedBy).toBe(o1.adminRecorder);
    expect(copy.consentNoticeVersion).toBe(HR_MINUTES_COPY_NOTICE_VERSION);
    expect(copy.sourceStatus).toBe('current');

    const singleGet = await rt.query<HrMinutesCopyView>(
      'hr.minutes_copy.get',
      { copyId: copy.id },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(singleGet.id).toBe(copy.id);

    const sensitiveAudit = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.minutes_copy.get' AND target_id = $2`,
      [o1.orgId, copy.id],
    );
    expect(sensitiveAudit.rows.length).toBeGreaterThanOrEqual(1);

    // Entity-scoped member is refused HR minutes copy queries, and le_scope RLS isolates record_minutes by legal entity.
    expect(
      await errCode(rt.query('hr.minutes_copy.list', { candidateId }, { actor: asUser(o1.scopedMember), orgId: o1.orgId })),
    ).toBe('FORBIDDEN');
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.owner, o1.branchEntity],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const { rows: branchScopedRows } = await leClient.query<{ id: string }>(
        'SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1 AND id = $2',
        [o1.orgId, copy.id],
      );
      expect(branchScopedRows).toEqual([]);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    // Non-HR meeting attendee & viewer are refused HR copy queries and meetings.minutes.hr_links.
    expect(
      await errCode(rt.query('hr.minutes_copy.list', { candidateId }, { actor: asUser(o1.attendee), orgId: o1.orgId })),
    ).toBe('FORBIDDEN');
    expect(
      await errCode(rt.query('hr.minutes_copy.get', { copyId: copy.id }, { actor: asUser(o1.attendee), orgId: o1.orgId })),
    ).toBe('FORBIDDEN');
    expect(
      await errCode(
        rt.query('meetings.minutes.hr_links', { meetingId: interviewMeeting }, { actor: asUser(o1.attendee), orgId: o1.orgId }),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await errCode(
        rt.query('meetings.minutes.hr_links', { meetingId: interviewMeeting }, { actor: asUser(o1.viewer), orgId: o1.orgId }),
      ),
    ).toBe('FORBIDDEN');

    // Cross-org isolation.
    expect(
      await errCode(rt.query('hr.minutes_copy.get', { copyId: copy.id }, { actor: asUser(o2.owner), orgId: o2.orgId })),
    ).toBe('HR_MINUTES_COPY_NOT_FOUND');

    // Id-only links visible to recorder/owner/admin.
    const linksView = await rt.query<MeetingsHrLinksResult>(
      'meetings.minutes.hr_links',
      { meetingId: interviewMeeting },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(linksView.items).toHaveLength(1);
    expect(Object.keys(linksView.items[0]!).sort()).toEqual(['copyId', 'createdAt', 'id']);

    // 6. Source status transitions: republished -> redacted -> erased (meeting deleted preserves HR copy!).
    await adminPool.query(
      `UPDATE ludy_meetings.meeting_result
       SET updated_at = now() + interval '5 seconds', summary = 'Republished later'
       WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`,
      [o1.orgId, interviewMeeting],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.result.publish', $4, 'ok', 'meetings.meeting', $3, $5, now() + interval '5 seconds')`,
      [o1.orgId, o1.adminRecorder, interviewMeeting, randomUUID(), '0'.repeat(64)],
    );
    expect(
      (
        await rt.query<HrMinutesCopyView>(
          'hr.minutes_copy.get',
          { copyId: copy.id },
          { actor: asUser(o1.owner), orgId: o1.orgId },
        )
      ).sourceStatus,
    ).toBe('republished');
    expect(
      (
        await rt.query<HrMinutesCopyView>(
          'hr.minutes_copy.get',
          { copyId: copy.id },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        )
      ).sourceStatus,
    ).toBe('republished');

    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.transcript.redact', $4, 'ok', 'meetings.meeting', $3, $5, now() + interval '10 seconds')`,
      [o1.orgId, o1.adminRecorder, interviewMeeting, randomUUID(), '0'.repeat(64)],
    );
    expect(
      (
        await rt.query<HrMinutesCopyView>(
          'hr.minutes_copy.get',
          { copyId: copy.id },
          { actor: asUser(o1.owner), orgId: o1.orgId },
        )
      ).sourceStatus,
    ).toBe('redacted');
    expect(
      (
        await rt.query<HrMinutesCopyView>(
          'hr.minutes_copy.get',
          { copyId: copy.id },
          { actor: asUser(o1.adminRecorder), orgId: o1.orgId },
        )
      ).sourceStatus,
    ).toBe('redacted');

    // Meeting deletion deletes minutes_hr_link via cascade while HR copy survives as 'erased'!
    await rt.execute('meetings.meeting.delete', { meetingId: interviewMeeting }, { actor: asUser(o1.adminRecorder), orgId: o1.orgId });
    const afterDelete = await rt.query<HrMinutesCopyView>(
      'hr.minutes_copy.get',
      { copyId: copy.id },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(afterDelete.sourceStatus).toBe('erased');
    expect(afterDelete.summary).toBe('Strong engineering fundamentals.');
    const remainingLinks = await adminPool.query(
      `SELECT id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND copy_id = $2`,
      [o1.orgId, copy.id],
    );
    expect(remainingLinks.rows).toHaveLength(0);

    // Candidate erasure blanks the surviving HR minutes copy.
    await rt.execute('hr.recruiting.candidate.erase', { candidateId }, { actor: asMfa(o1.owner), orgId: o1.orgId });
    const erasedCandList = await rt.query<HrMinutesCopyListResult>(
      'hr.minutes_copy.list',
      { candidateId },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    expect(erasedCandList.items[0]?.summary).toBe('[erased]');
    expect(erasedCandList.items[0]?.decisions).toEqual([]);
    expect(erasedCandList.items[0]?.actionItems).toEqual([]);
    expect(erasedCandList.items[0]?.consentSubjectName).toBe(HR_ERASED_NAME);
    expect(erasedCandList.items[0]?.erasedAt).not.toBeNull();

    // 7. 1:1 attach -> switch OFF & HR app OFF -> detach_hr still removes both sides (runsWhenOff + off-switch detach),
    //    and a second 1:1 copy erased via hr.payroll.employee.erase + hr.minutes_copy.delete while Meetings is off.
    const oneOnOneA = await seedMeeting(o1.orgId, o1.owner, o1.attendee, {
      publishedSummary: '1:1 performance check-in',
      publishedDecisions: ['Raise target'],
      publishedItem: 'Update OKR',
    });
    const oneOnOneB = await seedMeeting(o1.orgId, o1.owner, o1.attendee, {
      publishedSummary: '1:1 exit handoff',
      publishedDecisions: ['Transfer docs'],
      publishedItem: 'Archive laptop',
    });
    const attachA = await rt.execute<{ copyId: string }>(
      'meetings.minutes.attach_hr',
      {
        meetingId: oneOnOneA,
        kind: 'one_on_one',
        targetId: employeeId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Pham Van Cuong',
        confirmed: true,
      },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    const attachB = await rt.execute<{ copyId: string }>(
      'meetings.minutes.attach_hr',
      {
        meetingId: oneOnOneB,
        kind: 'one_on_one',
        targetId: employeeId,
        consentMethod: 'in_writing',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Pham Van Cuong',
        confirmed: true,
      },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );

    // Turn attach switch off and turn HR module off; detach_hr still works cleanly!
    await rt.execute('kernel.org.set_hr_minutes_attach', { enabled: false }, { actor: asUser(o1.owner), orgId: o1.orgId });
    await rt.execute('kernel.org.set_app', { module: 'hr', enabled: false }, { actor: asUser(o1.owner), orgId: o1.orgId });

    await rt.execute(
      'meetings.minutes.detach_hr',
      { meetingId: oneOnOneA, copyId: attachA.copyId },
      { actor: asUser(o1.owner), orgId: o1.orgId },
    );
    const checkDetached = await adminPool.query(
      `SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1 AND id = $2`,
      [o1.orgId, attachA.copyId],
    );
    expect(checkDetached.rows).toHaveLength(0);

    // Employee erasure runs with HR off too and blanks remaining copy attachB.
    await rt.execute('hr.payroll.employee.erase', { employeeId }, { actor: asMfa(o1.owner), orgId: o1.orgId });
    const empAfterErase = await adminPool.query<{ summary: string; erased_at: Date | null }>(
      `SELECT summary, erased_at FROM ludy_hr.record_minutes WHERE org_id = $1 AND id = $2`,
      [o1.orgId, attachB.copyId],
    );
    expect(empAfterErase.rows[0]?.summary).toBe('[erased]');
    expect(empAfterErase.rows[0]?.erased_at).not.toBeNull();

    // Re-enable HR, turn Meetings off, and verify hr.minutes_copy.delete works (runsWhenOff) and cleans link.
    await rt.execute('kernel.org.set_app', { module: 'hr', enabled: true }, { actor: asUser(o1.owner), orgId: o1.orgId });
    await rt.execute('kernel.org.set_app', { module: 'meetings', enabled: false }, { actor: asUser(o1.owner), orgId: o1.orgId });
    await rt.execute('hr.minutes_copy.delete', { copyId: attachB.copyId }, { actor: asUser(o1.owner), orgId: o1.orgId });
    const linkAfterDelete = await adminPool.query(
      `SELECT id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND copy_id = $2`,
      [o1.orgId, attachB.copyId],
    );
    expect(linkAfterDelete.rows).toHaveLength(0);
  }, 60_000);

  it('rejects mismatched (copyId, meetingId) pairs in hr_status, aggregates audit events in SQL, and fails closed on malformed attachedAt (#10202)', async () => {
    const org = await seedOrg('harden-status');
    await rt.execute('kernel.org.set_hr_minutes_attach', { enabled: true }, { actor: asUser(org.owner), orgId: org.orgId });

    const candidateId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, display_name, email, stage)
       VALUES ($1, $2, $3, 'Le Thi Binh', 'binh@harden.example', 'screening')`,
      [org.orgId, candidateId, org.defaultEntity],
    );

    const meetingA = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Initial summary A',
      publishedDecisions: ['Decision A'],
      publishedItem: 'Action A',
    });
    const privateMeetingB = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Private meeting B summary',
      publishedDecisions: ['Secret B'],
      publishedItem: 'Action B',
    });
    const pubOnlyMeetingC = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Initial summary C',
      publishedDecisions: ['Decision C'],
      publishedItem: 'Action C',
    });

    const attachA = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: meetingA,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Le Thi Binh',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    const attachC = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: pubOnlyMeetingC,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Le Thi Binh',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );

    const copyAView = await rt.query<HrMinutesCopyView>(
      'hr.minutes_copy.get',
      { copyId: attachA.copyId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Seed post-attach redact and publish audit events on privateMeetingB (owner is NOT an attendee).
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.result.publish', $4, 'ok', 'meetings.meeting', $3, $6, now() + interval '5 seconds'),
              ($1, 'user', $2, 'meetings.transcript.redact', $5, 'ok', 'meetings.meeting', $3, $6, now() + interval '10 seconds')`,
      [org.orgId, org.adminRecorder, privateMeetingB, randomUUID(), randomUUID(), '0'.repeat(64)],
    );

    // Forged pair { copyId: copyA, meetingId: privateMeetingB } must immediately resolve to 'erased'
    // and never leak privateMeetingB's redact/republish history (for both non-attendee owner and recorder).
    for (const actorId of [org.owner, org.adminRecorder]) {
      const forgedOnly = await rt.query<MeetingsHrStatusResult>(
        'meetings.minutes.hr_status',
        {
          items: [
            {
              copyId: attachA.copyId,
              meetingId: privateMeetingB,
              minutesKey: attachA.minutesKey,
              attachedAt: copyAView.createdAt,
            },
          ],
        },
        { actor: asUser(actorId), orgId: org.orgId },
      );
      expect(forgedOnly.items).toEqual([{ copyId: attachA.copyId, status: 'erased' }]);
    }

    // Mixed batch: valid (copyA, meetingA) resolves 'current', forged (copyA, privateMeetingB) resolves 'erased',
    // and unknown copyId paired with privateMeetingB resolves 'erased'.
    const unknownCopyId = randomUUID();
    const mixedStatus = await rt.query<MeetingsHrStatusResult>(
      'meetings.minutes.hr_status',
      {
        items: [
          {
            copyId: attachA.copyId,
            meetingId: meetingA,
            minutesKey: attachA.minutesKey,
            attachedAt: copyAView.createdAt,
          },
          {
            copyId: attachA.copyId,
            meetingId: privateMeetingB,
            minutesKey: attachA.minutesKey,
            attachedAt: copyAView.createdAt,
          },
          {
            copyId: unknownCopyId,
            meetingId: privateMeetingB,
            minutesKey: attachA.minutesKey,
            attachedAt: copyAView.createdAt,
          },
        ],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(mixedStatus.items).toEqual([
      { copyId: attachA.copyId, status: 'current' },
      { copyId: attachA.copyId, status: 'erased' },
      { copyId: unknownCopyId, status: 'erased' },
    ]);

    // Multiple historical publish and redact events on meetingA aggregate accurately via SQL GROUP BY + MAX(occurred_at):
    // latest publish (+15s) > latest redact (+10s) => 'republished' for both owner and adminRecorder.
    await adminPool.query(
      `UPDATE ludy_meetings.meeting_result
       SET summary = 'Republished multi-event summary A', updated_at = now() + interval '15 seconds'
       WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`,
      [org.orgId, meetingA],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.result.publish', $4, 'ok', 'meetings.meeting', $3, $9, now() - interval '60 seconds'),
              ($1, 'user', $2, 'meetings.transcript.redact', $5, 'ok', 'meetings.meeting', $3, $9, now() - interval '30 seconds'),
              ($1, 'user', $2, 'meetings.result.publish', $6, 'ok', 'meetings.meeting', $3, $9, now() + interval '5 seconds'),
              ($1, 'user', $2, 'meetings.transcript.redact', $7, 'ok', 'meetings.meeting', $3, $9, now() + interval '10 seconds'),
              ($1, 'user', $2, 'meetings.result.publish', $8, 'ok', 'meetings.meeting', $3, $9, now() + interval '15 seconds')`,
      [
        org.orgId,
        org.adminRecorder,
        meetingA,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        '0'.repeat(64),
      ],
    );
    for (const actorId of [org.owner, org.adminRecorder]) {
      const multiPub = await rt.query<MeetingsHrStatusResult>(
        'meetings.minutes.hr_status',
        {
          items: [
            {
              copyId: attachA.copyId,
              meetingId: meetingA,
              minutesKey: attachA.minutesKey,
              attachedAt: copyAView.createdAt,
            },
          ],
        },
        { actor: asUser(actorId), orgId: org.orgId },
      );
      expect(multiPub.items).toEqual([{ copyId: attachA.copyId, status: 'republished' }]);
    }

    // Adding a newer redact (+25s) > latest publish (+15s) transitions both callers to 'redacted'.
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.transcript.redact', $4, 'ok', 'meetings.meeting', $3, $5, now() + interval '25 seconds')`,
      [org.orgId, org.adminRecorder, meetingA, randomUUID(), '0'.repeat(64)],
    );
    for (const actorId of [org.owner, org.adminRecorder]) {
      const multiRedact = await rt.query<MeetingsHrStatusResult>(
        'meetings.minutes.hr_status',
        {
          items: [
            {
              copyId: attachA.copyId,
              meetingId: meetingA,
              minutesKey: attachA.minutesKey,
              attachedAt: copyAView.createdAt,
            },
          ],
        },
        { actor: asUser(actorId), orgId: org.orgId },
      );
      expect(multiRedact.items).toEqual([{ copyId: attachA.copyId, status: 'redacted' }]);
    }

    // Seed a single publish event on pubOnlyMeetingC, then pass malformed attachedAt values:
    // fail-closed parsing must never mask a redaction or republish as 'current' (for both
    // unreadable owner and readable recorder whose published snapshot diverged).
    await adminPool.query(
      `UPDATE ludy_meetings.meeting_result
       SET summary = 'Republished summary C', updated_at = now()
       WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`,
      [org.orgId, pubOnlyMeetingC],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, occurred_at)
       VALUES ($1, 'user', $2, 'meetings.result.publish', $4, 'ok', 'meetings.meeting', $3, $5, now() - interval '1 second')`,
      [org.orgId, org.adminRecorder, pubOnlyMeetingC, randomUUID(), '0'.repeat(64)],
    );
    for (const actorId of [org.owner, org.adminRecorder]) {
      for (const badAttachedAt of ['not-a-date', '']) {
        const badDateRes = await rt.query<MeetingsHrStatusResult>(
          'meetings.minutes.hr_status',
          {
            items: [
              {
                copyId: attachA.copyId,
                meetingId: meetingA,
                minutesKey: attachA.minutesKey,
                attachedAt: badAttachedAt,
              },
              {
                copyId: attachC.copyId,
                meetingId: pubOnlyMeetingC,
                minutesKey: attachC.minutesKey,
                attachedAt: badAttachedAt,
              },
            ],
          },
          { actor: asUser(actorId), orgId: org.orgId },
        );
        expect(badDateRes.items).toEqual([
          { copyId: attachA.copyId, status: 'redacted' },
          { copyId: attachC.copyId, status: 'republished' },
        ]);
      }
    }
  }, 60_000);

  it('serializes concurrent attach_hr and detach_hr while preserving non-attendee manager and post-erasure detach (#10202)', async () => {
    const org = await seedOrg('harden-detach');
    await rt.execute('kernel.org.set_hr_minutes_attach', { enabled: true }, { actor: asUser(org.owner), orgId: org.orgId });

    const candidateId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, display_name, email, stage)
       VALUES ($1, $2, $3, 'Tran Van Dung', 'dung@harden.example', 'screening')`,
      [org.orgId, candidateId, org.defaultEntity],
    );

    // 1. Non-attendee manager detach (ADR-0063 M6) + unauthorized caller error codes preserved.
    const managerDetachMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Manager detach meeting',
    });
    const attachedForManager = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: managerDetachMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Tran Van Dung',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );

    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.detach_hr',
          { meetingId: managerDetachMeeting, copyId: attachedForManager.copyId },
          { actor: asUser(org.attendee), orgId: org.orgId },
        ),
      ),
    ).toBe('FORBIDDEN');
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.detach_hr',
          { meetingId: managerDetachMeeting, copyId: attachedForManager.copyId },
          { actor: asUser(org.memberRecorder), orgId: org.orgId },
        ),
      ),
    ).toBe('MEETING_NOT_FOUND');

    // Non-attendee owner cannot read the attendees-only meeting under RLS, yet detach_hr succeeds cleanly.
    const managerDetachRes = await rt.execute<{ meetingId: string; copyId: string; detached: boolean }>(
      'meetings.minutes.detach_hr',
      { meetingId: managerDetachMeeting, copyId: attachedForManager.copyId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(managerDetachRes).toEqual({
      meetingId: managerDetachMeeting,
      copyId: attachedForManager.copyId,
      detached: true,
    });
    const afterManagerDetach = await adminPool.query(
      `SELECT id FROM ludy_hr.record_minutes WHERE org_id = $1 AND id = $2`,
      [org.orgId, attachedForManager.copyId],
    );
    expect(afterManagerDetach.rows).toHaveLength(0);

    // 2. Post-erasure detach: text-purged meeting allows recorder detach, and deleted meeting allows
    //    manager detach_hr to fail cleanly with HR_MINUTES_LINK_NOT_FOUND (and hr.minutes_copy.delete to succeed).
    const purgedMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Text-purged meeting',
    });
    const attachedPurged = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: purgedMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Tran Van Dung',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    await adminPool.query(
      `UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`,
      [org.orgId, purgedMeeting],
    );
    const purgedDetach = await rt.execute<{ detached: boolean }>(
      'meetings.minutes.detach_hr',
      { meetingId: purgedMeeting, copyId: attachedPurged.copyId },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    expect(purgedDetach.detached).toBe(true);

    const deletedMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Deleted meeting before detach',
    });
    const attachedDeleted = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: deletedMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Tran Van Dung',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    await rt.execute('meetings.meeting.delete', { meetingId: deletedMeeting }, { actor: asUser(org.adminRecorder), orgId: org.orgId });
    expect(
      await errCode(
        rt.execute(
          'meetings.minutes.detach_hr',
          { meetingId: deletedMeeting, copyId: attachedDeleted.copyId },
          { actor: asUser(org.owner), orgId: org.orgId },
        ),
      ),
    ).toBe('HR_MINUTES_LINK_NOT_FOUND');
    await rt.execute('hr.minutes_copy.delete', { copyId: attachedDeleted.copyId }, { actor: asUser(org.owner), orgId: org.orgId });

    // 3. Concurrent confirmRepeat replace-attach and detach_hr serialize without deadlocks or orphan links
    //    (both recorder vs recorder AND recorder vs non-attendee manager).
    for (const detacher of [org.adminRecorder, org.owner]) {
      const raceMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
        publishedSummary: 'Concurrent attach/detach race meeting',
      });
      const initial = await rt.execute<MeetingsAttachHrResult>(
        'meetings.minutes.attach_hr',
        {
          meetingId: raceMeeting,
          kind: 'interview',
          targetId: candidateId,
          consentMethod: 'told_at_start',
          consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
          consentSubjectName: 'Tran Van Dung',
          confirmed: true,
        },
        { actor: asUser(org.adminRecorder), orgId: org.orgId },
      );

      const [attachOutcome, detachOutcome] = await Promise.allSettled([
        rt.execute<MeetingsAttachHrResult>(
          'meetings.minutes.attach_hr',
          {
            meetingId: raceMeeting,
            kind: 'interview',
            targetId: candidateId,
            consentMethod: 'in_writing',
            consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
            consentSubjectName: 'Tran Van Dung',
            confirmed: true,
            confirmRepeat: true,
          },
          { actor: asUser(org.adminRecorder), orgId: org.orgId },
        ),
        rt.execute(
          'meetings.minutes.detach_hr',
          { meetingId: raceMeeting, copyId: initial.copyId },
          { actor: asUser(detacher), orgId: org.orgId },
        ),
      ]);

      expect(attachOutcome.status).toBe('fulfilled');
      if (detachOutcome.status === 'rejected') {
        expect((detachOutcome.reason as { code?: string }).code).toBe('HR_MINUTES_LINK_NOT_FOUND');
      }
      const latestCopyId = (attachOutcome as PromiseFulfilledResult<MeetingsAttachHrResult>).value.copyId;
      const [linksAfter, copiesAfter] = await Promise.all([
        adminPool.query<{ copy_id: string }>(
          `SELECT copy_id::text AS copy_id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND meeting_id = $2`,
          [org.orgId, raceMeeting],
        ),
        adminPool.query<{ id: string }>(
          `SELECT id::text AS id FROM ludy_hr.record_minutes WHERE org_id = $1 AND meeting_id = $2`,
          [org.orgId, raceMeeting],
        ),
      ]);
      expect(linksAfter.rows).toEqual([{ copy_id: latestCopyId }]);
      expect(copiesAfter.rows).toEqual([{ id: latestCopyId }]);
    }

    // 4. Concurrent confirmRepeat replace-attach vs hr.minutes_copy.delete (which invokes detach_hr
    //    nested after locking ludy_hr.record_minutes) must not AB-BA deadlock or leave orphans.
    const hrDeleteRaceMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Concurrent attach vs hr.minutes_copy.delete meeting',
    });
    const initialForHrDelete = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: hrDeleteRaceMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Tran Van Dung',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    const [attachVsHrDel, hrDelOutcome] = await Promise.allSettled([
      rt.execute<MeetingsAttachHrResult>(
        'meetings.minutes.attach_hr',
        {
          meetingId: hrDeleteRaceMeeting,
          kind: 'interview',
          targetId: candidateId,
          consentMethod: 'in_writing',
          consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
          consentSubjectName: 'Tran Van Dung',
          confirmed: true,
          confirmRepeat: true,
        },
        { actor: asUser(org.adminRecorder), orgId: org.orgId },
      ),
      rt.execute(
        'hr.minutes_copy.delete',
        { copyId: initialForHrDelete.copyId },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ]);
    expect(attachVsHrDel.status).toBe('fulfilled');
    if (hrDelOutcome.status === 'rejected') {
      expect((hrDelOutcome.reason as { code?: string }).code).toBe('HR_MINUTES_COPY_NOT_FOUND');
    }
    const latestHrDelCopyId = (attachVsHrDel as PromiseFulfilledResult<MeetingsAttachHrResult>).value.copyId;
    const [linksAfterHrDel, copiesAfterHrDel] = await Promise.all([
      adminPool.query<{ copy_id: string }>(
        `SELECT copy_id::text AS copy_id FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND meeting_id = $2`,
        [org.orgId, hrDeleteRaceMeeting],
      ),
      adminPool.query<{ id: string }>(
        `SELECT id::text AS id FROM ludy_hr.record_minutes WHERE org_id = $1 AND meeting_id = $2`,
        [org.orgId, hrDeleteRaceMeeting],
      ),
    ]);
    expect(linksAfterHrDel.rows).toEqual([{ copy_id: latestHrDelCopyId }]);
    expect(copiesAfterHrDel.rows).toEqual([{ id: latestHrDelCopyId }]);
  }, 60_000);

  it('truncates UTF-16 surrogate pairs safely across snapshot builders and caps >200 action items deterministically in SQL (#10202)', async () => {
    const org = await seedOrg('harden-utf16');
    await rt.execute('kernel.org.set_hr_minutes_attach', { enabled: true }, { actor: asUser(org.owner), orgId: org.orgId });

    const candidateId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, display_name, email, stage)
       VALUES ($1, $2, $3, 'Hoang Thi Lan', 'lan@harden.example', 'screening')`,
      [org.orgId, candidateId, org.defaultEntity],
    );

    // 1. Surrogate pair boundary test: each value satisfies Postgres char_length checks while exceeding
    //    JS UTF-16 code unit limits right across surrogate boundaries (200, 300, 1000, 8000).
    const emojiMeeting = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: `${'a'.repeat(7997)}😀😀`,
      publishedDecisions: [`${'b'.repeat(997)}🚀🚀`, `${'c'.repeat(998)}🎉🎉`],
      publishedItem: null,
    });
    await adminPool.query(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds)
       VALUES ($1, $2, $3, $4, $5, 'published', 10)`,
      [org.orgId, emojiMeeting, `${'t'.repeat(297)}🔥🔥`, `${'w'.repeat(197)}👩👩`, `${'d'.repeat(198)}📅📅`],
    );

    const emojiAttach = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: emojiMeeting,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Hoang Thi Lan',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );

    // Querying as adminRecorder invokes readPublishedSnapshotsBatch via meetings.minutes.hr_status;
    // sourceStatus === 'current' proves single and batch snapshot builders yield identical minutesKey.
    const emojiCopy = await rt.query<HrMinutesCopyView>(
      'hr.minutes_copy.get',
      { copyId: emojiAttach.copyId },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    expect(emojiCopy.minutesKey).toBe(emojiAttach.minutesKey);
    expect(emojiCopy.sourceStatus).toBe('current');
    expect(emojiCopy.summary).toBe(`${'a'.repeat(7997)}😀`);
    expect(emojiCopy.summary.length).toBe(7999);
    expect(hasLoneSurrogate(emojiCopy.summary)).toBe(false);
    expect(emojiCopy.decisions).toEqual([`${'b'.repeat(997)}🚀`, `${'c'.repeat(998)}🎉`]);
    expect(emojiCopy.decisions[0]!.length).toBe(999);
    expect(emojiCopy.decisions[1]!.length).toBe(1000);
    expect(emojiCopy.decisions.every((d) => !hasLoneSurrogate(d))).toBe(true);
    expect(emojiCopy.actionItems).toEqual([
      {
        title: `${'t'.repeat(297)}🔥`,
        who: `${'w'.repeat(197)}👩`,
        when: `${'d'.repeat(198)}📅`,
      },
    ]);
    expect(emojiCopy.actionItems[0]!.title.length).toBe(299);
    expect(emojiCopy.actionItems[0]!.who.length).toBe(199);
    expect(emojiCopy.actionItems[0]!.when.length).toBe(200);
    expect(hasLoneSurrogate(emojiCopy.actionItems[0]!.title)).toBe(false);
    expect(hasLoneSurrogate(emojiCopy.actionItems[0]!.who)).toBe(false);
    expect(hasLoneSurrogate(emojiCopy.actionItems[0]!.when)).toBe(false);

    // 2. >200 published action items across two meetings cap deterministically at 200 in SQL
    //    (single .limit(200) matches batch ROW_NUMBER() OVER (PARTITION BY meeting_id ...) <= 200).
    const bigMeeting1 = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Big meeting 1 with 215 items',
      publishedItem: null,
    });
    const bigMeeting2 = await seedMeeting(org.orgId, org.adminRecorder, org.attendee, {
      publishedSummary: 'Big meeting 2 with 205 items',
      publishedItem: null,
    });

    // Insert in reverse transcript_seconds order to verify deterministic SQL ordering before capping.
    await adminPool.query(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds)
       SELECT $1, $2, 'M1 Item #' || lpad(g::text, 3, '0'), 'Lead', 'Today', 'published', g
       FROM generate_series(215, 1, -1) AS g`,
      [org.orgId, bigMeeting1],
    );
    await adminPool.query(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds)
       SELECT $1, $2, 'M2 Item #' || lpad(g::text, 3, '0'), 'Lead', 'Today', 'published', g
       FROM generate_series(205, 1, -1) AS g`,
      [org.orgId, bigMeeting2],
    );

    const bigAttach1 = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: bigMeeting1,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Hoang Thi Lan',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    const bigAttach2 = await rt.execute<MeetingsAttachHrResult>(
      'meetings.minutes.attach_hr',
      {
        meetingId: bigMeeting2,
        kind: 'interview',
        targetId: candidateId,
        consentMethod: 'told_at_start',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Hoang Thi Lan',
        confirmed: true,
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );

    const bigCopy1 = await rt.query<HrMinutesCopyView>(
      'hr.minutes_copy.get',
      { copyId: bigAttach1.copyId },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    expect(bigCopy1.actionItems).toHaveLength(200);
    expect(bigCopy1.actionItems[0]?.title).toBe('M1 Item #001');
    expect(bigCopy1.actionItems[199]?.title).toBe('M1 Item #200');
    expect(bigCopy1.actionItems.some((item) => item.title.includes('#201'))).toBe(false);

    // Batch hr_status across both meetings proves ROW_NUMBER() window cap produces identical minutesKey hashes.
    const batchStatus = await rt.query<MeetingsHrStatusResult>(
      'meetings.minutes.hr_status',
      {
        items: [
          {
            copyId: bigAttach1.copyId,
            meetingId: bigMeeting1,
            minutesKey: bigAttach1.minutesKey,
            attachedAt: bigCopy1.createdAt,
          },
          {
            copyId: bigAttach2.copyId,
            meetingId: bigMeeting2,
            minutesKey: bigAttach2.minutesKey,
            attachedAt: bigCopy1.createdAt,
          },
        ],
      },
      { actor: asUser(org.adminRecorder), orgId: org.orgId },
    );
    expect(batchStatus.items).toEqual([
      { copyId: bigAttach1.copyId, status: 'current' },
      { copyId: bigAttach2.copyId, status: 'current' },
    ]);
  }, 60_000);
});
