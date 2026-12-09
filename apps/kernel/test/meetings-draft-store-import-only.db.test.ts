// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's hand-written draft in a meeting made by a platform import (Meetings #7701, found by the review of #7699). A meeting made by importing a platform recording holds the consent for that recording alone
// (IMPORT_ONLY, `meetingImportState`): `meetings.transcript.draft_store` stores text the recorder wrote, so it refuses such a meeting as an upload or an attached file is refused, whatever the state of the import and
// whatever the consent method on record. It still takes a meeting of the recorder's own, clears a draft (no line writes no text), and lets the import's own claimed recording through, as recording a media does.
// A real database, as every command test of the module.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { IMPORT_CONSENT_NOTICE_VERSION } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const OLD = [{ startSeconds: 0, endSeconds: 2, speakerLabel: 'Lan', text: 'Dòng cũ của người ghi' }];
const NEW = [{ startSeconds: 0, endSeconds: 2, speakerLabel: 'Lan', text: 'Dòng mới gõ tay' }];

suite('meetings.transcript.draft_store in a platform-import meeting (#7701)', () => {
  const dbName = `ludy_test_mtg_dsimp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let runtime: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const sql = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => adminPool!.query<R>(text, params);
  const store = (who: string, meetingId: string, segments: unknown[]) => exec<{ meetingId: string; stored: number }>(who, 'meetings.transcript.draft_store', { meetingId, segments });
  const refusedWith = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise;
    } catch (error: unknown) {
      return (error as { code?: string }).code ?? 'ERROR';
    }
    return 'NOT_REFUSED';
  };
  const texts = async (meetingId: string) => (await sql<{ text: string }>(`SELECT text FROM ludy_meetings.transcript_segment WHERE org_id = $1::uuid AND meeting_id = $2::uuid AND stage = 'draft' ORDER BY start_seconds`, [orgId, meetingId])).rows.map((r) => r.text);

  // A meeting of the recorder's own that already holds a draft, as a recording that was transcribed and corrected is.
  async function seedMeeting(): Promise<string> {
    const meetingId = randomUUID();
    await sql(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp đã ghi', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.recorder],
    );
    await store('recorder', meetingId, OLD);
    return meetingId;
  }

  let connectionId = '';
  let otherConnectionId = '';
  const link = (meetingId: string, status: string, who: 'recorder' | 'other' = 'recorder') => {
    // `staging_key` is held exactly while the recording is importing, staged or claimed.
    const staging = ['importing', 'staged', 'claimed'].includes(status) ? `staging/${randomUUID().replaceAll('-', '').padEnd(64, 'a')}` : null;
    return sql(
      `INSERT INTO ludy_kernel.meeting_platform_recording (org_id, id, connection_id, user_id, external_id, title, started_at, has_audio, has_video, has_transcript, status, meeting_id, staging_key)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'Họp nền tảng', now(), false, false, true, $6, $7::uuid, $8)`,
      [orgId, randomUUID(), who === 'recorder' ? connectionId : otherConnectionId, users[who], randomUUID(), status, meetingId, staging],
    );
  };

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    const adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'mtg-dsimp-app-pw', ludy_worker: 'mtg-dsimp-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'mtg-dsimp-app-pw';
    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const appDb = createDb(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'other']) {
      users[key] = await upsertIdentity(appDb, { issuer: 'mtg-dsimp', subject: key, email: `${key}@mtg-dsimp.test`, name: key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Cong ty Go Tay')).orgId;
    await sql(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'member')`, [orgId, users.recorder, users.other]);
    const connection = (who: string) =>
      sql<{ id: string }>(`INSERT INTO ludy_kernel.meeting_platform_connection (org_id, user_id, provider, external_account, display_name) VALUES ($1::uuid, $2::uuid, 'sandbox', $3, 'Sandbox') RETURNING id`, [orgId, users[who], `${who}-${randomUUID()}@sandbox.test`]);
    connectionId = (await connection('recorder')).rows[0]!.id;
    otherConnectionId = (await connection('other')).rows[0]!.id;
  }, 300_000);

  afterAll(async () => {
    setSummaryEnabled(false);
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('refuses text written by hand into a meeting made by importing a platform recording (IMPORT_ONLY), whatever the state of the import, and keeps the draft it found', async () => {
    // A failed import, a dismissed one and a finished one: the link row alone says the meeting came from a platform. A recording of another member is no claim of the recorder's, so it refuses too.
    for (const status of ['failed', 'dismissed', 'imported', 'importing', 'staged']) {
      const meetingId = await seedMeeting();
      await link(meetingId, status);
      expect(await refusedWith(store('recorder', meetingId, NEW)), status).toBe('IMPORT_ONLY');
      expect(await texts(meetingId), status).toEqual(['Dòng cũ của người ghi']);
    }
    const another = await seedMeeting();
    await sql(`UPDATE ludy_meetings.meeting SET consent_method = 'platform_notice' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, another]);
    await link(another, 'claimed', 'other');
    expect(await refusedWith(store('recorder', another, NEW)), 'claimed by another member').toBe('IMPORT_ONLY');
    expect(await texts(another)).toEqual(['Dòng cũ của người ghi']);

    // The consent on record is the platform's notice, or the import's notice version on a written method: refused with no link row too (the platform may have been disconnected since).
    const platformNotice = await seedMeeting();
    await sql(`UPDATE ludy_meetings.meeting SET consent_method = 'platform_notice' WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, platformNotice]);
    expect(await refusedWith(store('recorder', platformNotice, NEW))).toBe('IMPORT_ONLY');
    const importNotice = await seedMeeting();
    await sql(`UPDATE ludy_meetings.meeting SET consent_notice_version = $3 WHERE org_id = $1::uuid AND id = $2::uuid`, [orgId, importNotice, IMPORT_CONSENT_NOTICE_VERSION]);
    expect(await refusedWith(store('recorder', importNotice, NEW))).toBe('IMPORT_ONLY');
    expect(await texts(platformNotice)).toEqual(['Dòng cũ của người ghi']);
    expect(await texts(importNotice)).toEqual(['Dòng cũ của người ghi']);
  });

  it('still stores the draft of a meeting the recorder made, and lets the import\'s own claimed recording through (both sides of the rule)', async () => {
    // No import behind it: the new text replaces the draft, as before.
    const own = await seedMeeting();
    expect(await store('recorder', own, NEW)).toEqual({ meetingId: own, stored: 1 });
    expect(await texts(own)).toEqual(['Dòng mới gõ tay']);

    // The recorder's own claimed recording of the meeting (the import is under way and its request holds the claim): like recording a media, the rule lets it through.
    const claimed = await seedMeeting();
    await link(claimed, 'claimed');
    expect(await store('recorder', claimed, NEW)).toEqual({ meetingId: claimed, stored: 1 });
    expect(await texts(claimed)).toEqual(['Dòng mới gõ tay']);
    // Once the import is over the claim is gone and the meeting is refused again.
    await sql(`UPDATE ludy_kernel.meeting_platform_recording SET status = 'imported', staging_key = NULL WHERE org_id = $1::uuid AND meeting_id = $2::uuid`, [orgId, claimed]);
    expect(await refusedWith(store('recorder', claimed, OLD))).toBe('IMPORT_ONLY');
    expect(await texts(claimed)).toEqual(['Dòng mới gõ tay']);
  });

  it('still clears a draft in a platform-import meeting: no line writes no text, so the recorder can drop what the import brought', async () => {
    const meetingId = await seedMeeting();
    await link(meetingId, 'imported');
    expect(await store('recorder', meetingId, [])).toEqual({ meetingId, stored: 0 });
    expect(await texts(meetingId)).toEqual([]);
    // Nothing is writable afterwards either: an empty draft is no way to start writing.
    expect(await refusedWith(store('recorder', meetingId, NEW))).toBe('IMPORT_ONLY');
    expect(await texts(meetingId)).toEqual([]);
  });

  it('is still the recorder\'s command: another member is refused, with or without an import behind the meeting', async () => {
    const own = await seedMeeting();
    expect(await refusedWith(store('other', own, NEW))).not.toBe('NOT_REFUSED');
    const imported = await seedMeeting();
    await link(imported, 'imported');
    expect(await refusedWith(store('other', imported, NEW))).not.toBe('NOT_REFUSED');
    expect(await texts(own)).toEqual(['Dòng cũ của người ghi']);
    expect(await texts(imported)).toEqual(['Dòng cũ của người ghi']);
  });
});
