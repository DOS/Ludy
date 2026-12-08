// SPDX-License-Identifier: AGPL-3.0-only
// Projects automations, step 1 of #7090: the trigger_event CHECK of the rule table and of the run table accepts the two meeting events (`meeting.minutes_published`,
// `meeting.action_item_overdue`) and still refuses anything else, there is exactly one such CHECK on each table (the old one is gone), the contract list and the database
// list are the same set, and the migration can be applied again without a change. On PostgreSQL 17; set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL, each run makes its own database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import { PROJECT_AUTOMATION_TRIGGER_EVENTS } from '@ludy/kernel-contract';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const MIGRATION = '20270510060100_ludy_projects_automation_meeting_triggers.sql';
const suite = ADMIN ? describe : describe.skip;
const TABLES = ['project_automation_rule', 'project_automation_run'] as const;
const NEW_EVENTS = ['meeting.minutes_published', 'meeting.action_item_overdue'] as const;
const V2_EVENTS = [
  'cycle.completed',
  'github.pr_merged',
  'meeting.action_item_overdue',
  'meeting.minutes_published',
  'task.created',
  'task.overdue',
  'task.priority_changed',
  'task.status_changed',
  'task.subtasks_all_done',
  'triage.received',
];

suite('the meeting events as automation triggers (#7090, step 1)', () => {
  const dbName = `ludy_test_automation_meeting_triggers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  // The values of the CHECKs of a table that restrict trigger_event to a list, one array per constraint.
  const triggerChecksOn = (c: pg.Client, table: string) =>
    c
      .query<{ conname: string; def: string }>(
        `SELECT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS def FROM pg_catalog.pg_constraint c
          WHERE c.conrelid = $1::regclass AND c.contype = 'c' AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'`,
        [`ludy_projects.${table}`],
      )
      .then((r) => r.rows);
  const triggerChecks = (table: string) => admin((c) => triggerChecksOn(c, table));
  const valuesOf = (def: string): string[] => [...def.matchAll(/'([^']+)'::text/g)].map((m) => m[1] as string).sort();

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
  }, 300_000);

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('has exactly one trigger_event CHECK on the rule table and on the run table, and it holds the contract list and nothing else', async () => {
    const expected = [...PROJECT_AUTOMATION_TRIGGER_EVENTS].sort();
    expect(expected).toEqual(expect.arrayContaining([...NEW_EVENTS]));
    for (const table of TABLES) {
      const checks = await triggerChecks(table);
      expect(checks.map((c) => c.conname), `${table} has one trigger_event CHECK`).toEqual([`${table}_trigger_event_v3`]);
      expect(valuesOf(checks[0]!.def)).toEqual(expected);
    }
  });

  it('applies the migration again without a change', async () => {
    const sql = readFileSync(`${MIGRATIONS}/${MIGRATION}`, 'utf8');
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(sql);
        const before = await Promise.all(TABLES.map((t) => triggerChecksOn(c, t)));
        await c.query(sql);
        const after = await Promise.all(TABLES.map((t) => triggerChecksOn(c, t)));
        expect(after).toEqual(before);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  it('an old-named CHECK left on a table is replaced by the migration, whatever its generated name', async () => {
    // A database that still has the check of 20270504150000 under its generated name, and not the v2 one: the migration swaps it.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_projects.project_automation_run DROP CONSTRAINT project_automation_run_trigger_event_v3');
        await c.query(
          `ALTER TABLE ludy_projects.project_automation_run ADD CONSTRAINT project_automation_run_trigger_event_check
           CHECK (trigger_event IN ('task.created','task.status_changed','task.priority_changed','task.subtasks_all_done','github.pr_merged','triage.received','cycle.completed','task.overdue'))`,
        );
        await c.query(readFileSync(`${MIGRATIONS}/${MIGRATION}`, 'utf8'));
        const { rows } = await c.query<{ conname: string; def: string }>(
          `SELECT c.conname, pg_catalog.pg_get_constraintdef(c.oid) AS def FROM pg_catalog.pg_constraint c
            WHERE c.conrelid = 'ludy_projects.project_automation_run'::regclass AND c.contype = 'c' AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'`,
        );
        expect(rows.map((r) => r.conname)).toEqual(['project_automation_run_trigger_event_v2']);
        expect(valuesOf(rows[0]!.def)).toEqual(V2_EVENTS);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });
});
