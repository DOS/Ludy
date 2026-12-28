// The ludy_jobs schema comes only from committed migrations (External-tenant gate T6). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL)
// to a superuser URL; each test creates and drops its own database.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { JOB_SCHEMA, MAIL_QUEUES, QUEUES, SOCIAL_PUBLISH_QUEUES, pgBossSchemaVersion } from '../src/jobs-schema.ts';
import { rewriteHistoricalCoreSql } from './pre-cutover-db.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const created: string[] = [];

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function createDatabase(): Promise<string> {
  const name = `ludy_test_jobs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await withClient(ADMIN as string, (admin) => admin.query(`CREATE DATABASE ${name}`));
  created.push(name);
  const url = new URL(ADMIN as string);
  url.pathname = `/${name}`;
  return url.toString();
}

function loginUrl(adminUrl: string, username: string, password: string): string {
  const url = new URL(adminUrl);
  url.username = username;
  url.password = password;
  return url.toString();
}

suite('ludy_jobs from committed migrations', () => {
  afterAll(async () => {
    if (!ADMIN) return;
    for (const name of created) await withClient(ADMIN, (admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  });

  // #1780: a job created before its queue had a dead letter queue carries none (pg-boss stamps it at creation). The
  // backfill migration stamps the waiting, retrying and running ones, and leaves finished jobs and the dead letter
  // queue's own jobs alone; run again, it changes nothing.
  it('stamps the dead letter queue on jobs queued before it, and only on unfinished ones (#1780)', async () => {
    const adminUrl = await createDatabase();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const backfill = rewriteHistoricalCoreSql(readFileSync(join(MIGRATIONS, '20261104210000_crove_jobs_dead_letter_backfill.sql'), 'utf8'));
    await withClient(adminUrl, async (admin) => {
      const add = async (name: string, state: string) =>
        (
          await admin.query<{ id: string }>(`INSERT INTO ${JOB_SCHEMA}.job (name, data, state, dead_letter) VALUES ($1, '{}', $2::${JOB_SCHEMA}.job_state, NULL) RETURNING id`, [
            name,
            state,
          ])
        ).rows[0]?.id as string;
      const jobs = {
        created: await add(QUEUES.extract, 'created'),
        retry: await add(QUEUES.orgExport, 'retry'),
        active: await add(QUEUES.agentWake, 'active'),
        completed: await add(QUEUES.extract, 'completed'),
        failed: await add(QUEUES.extract, 'failed'),
        dlq: await add(QUEUES.deadLetter, 'created'),
      };
      const stamped = async () =>
        Object.fromEntries(
          await Promise.all(
            Object.entries(jobs).map(async ([state, id]) => [state, (await admin.query<{ d: string | null }>(`SELECT dead_letter AS d FROM ${JOB_SCHEMA}.job WHERE id = $1`, [id])).rows[0]?.d ?? null]),
          ),
        );
      for (let run = 0; run < 2; run++) {
        await admin.query('BEGIN');
        await admin.query(backfill);
        await admin.query('COMMIT');
        expect(await stamped(), `run ${run + 1}`).toEqual({
          created: QUEUES.deadLetter,
          retry: QUEUES.deadLetter,
          active: QUEUES.deadLetter,
          completed: null,
          failed: null,
          dlq: null,
        });
      }
    });
  });

  it('installs the expected version and queues; only the worker may use the schema', async () => {
    const adminUrl = await createDatabase();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await withClient(adminUrl, async (admin) => {
      const version = await admin.query<{ version: number }>(`SELECT max(version) AS version FROM ${JOB_SCHEMA}.version`);
      expect(version.rows[0]?.version).toBe(pgBossSchemaVersion());
      // Every queue but the dead letter queue sends its dead letters there (#1720), a queue a later migration creates too.
      const queues = await admin.query<{ name: string; policy: string; dead_letter: string | null }>(`SELECT name, policy, dead_letter FROM ${JOB_SCHEMA}.queue ORDER BY name`);
      expect(queues.rows).toEqual(
        [...Object.values(QUEUES), ...SOCIAL_PUBLISH_QUEUES, ...MAIL_QUEUES].sort().map((name) => ({
          name,
          // The e-invoice issue queue is exclusive: one job per draft waiting, running or retrying (#2502), which a standard queue's singleton key does not give. The marketplace poll queue is exclusive for the same reason: one poll per connection at a time (the MISA AMIS test queue too: one test per connection at a time, #3885) (#2519). Sign PDF inspect, seal and CA reconcile queues are exclusive so outbox replays and recovery sweeps coalesce per envelope or request (#3323, #3554).
          policy: name === QUEUES.einvoiceIssue || name === QUEUES.marketplacePoll || name === QUEUES.misaAmisTest || name === QUEUES.misaAmisMatch || name === QUEUES.marketplaceColumns || name === QUEUES.misaAmisPush || name === QUEUES.signPdfInspect || name === QUEUES.signPdfSeal || name === QUEUES.signPdfSealCsc || name === QUEUES.signCaReconcile || name === QUEUES.signBulkDispatch ? 'exclusive' : name === QUEUES.agentWake || name === QUEUES.adsSync || name === QUEUES.adsAutoboost || name === QUEUES.adsAutopilot || name === QUEUES.adsConversionDeliver || name === QUEUES.crmDyBundleGenerate || name === QUEUES.crmEnrichmentBatchScan || name === QUEUES.crmRepMailboxSync || name === QUEUES.crmRepMailboxExtract || name === QUEUES.emailDomainCheck || name === QUEUES.mailDomainCheck || name === QUEUES.mailAiTriage || name === QUEUES.emailCampaignReplyAi || name === QUEUES.emailHookDeliver || name === QUEUES.mcpWake || name === QUEUES.meetingHook || name === QUEUES.meetingChat || name === QUEUES.meetingsImport || name === QUEUES.messengerHookDeliver || name === QUEUES.signHookDeliver || name === QUEUES.signAnchorSubmit || name === QUEUES.signZnsDeliver || name === QUEUES.signSmsDeliver || name === QUEUES.projectsGithubHydrate || name === QUEUES.projectsGithubOutbound || name === QUEUES.projectsPortalZnsDeliver || SOCIAL_PUBLISH_QUEUES.includes(name) || MAIL_QUEUES.includes(name) ? 'stately' : 'standard',
          dead_letter: name === QUEUES.deadLetter ? null : QUEUES.deadLetter,
        })),
      );

      const functions = await admin.query<{ fn: string; pinned: boolean; public: boolean; worker: boolean; app: boolean }>(`
        SELECT p.oid::regprocedure::text AS fn,
               coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false) AS pinned,
               EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public,
               has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker,
               has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app
        FROM pg_proc p WHERE p.pronamespace = '${JOB_SCHEMA}'::regnamespace ORDER BY 1`);
      expect(functions.rows.length).toBeGreaterThan(0);
      for (const row of functions.rows) expect(row, row.fn).toMatchObject({ pinned: true, public: false, worker: true, app: false });

      const schema = await admin.query<{ worker: boolean; app: boolean; worker_create: boolean }>(`
        SELECT has_schema_privilege('ludy_worker', '${JOB_SCHEMA}', 'USAGE') AS worker,
               has_schema_privilege('ludy_app', '${JOB_SCHEMA}', 'USAGE') AS app,
               has_schema_privilege('ludy_worker', '${JOB_SCHEMA}', 'CREATE') AS worker_create`);
      expect(schema.rows).toEqual([{ worker: true, app: false, worker_create: false }]);
    });

    // The API role sees only the version, for /readyz.
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    await withClient(loginUrl(adminUrl, 'ludy_app', 'test-app-pw'), async (app) => {
      const { rows } = await app.query<{ version: number }>('SELECT ludy_kernel.jobs_schema_version() AS version');
      expect(rows[0]?.version).toBe(pgBossSchemaVersion());
      await expect(app.query(`SELECT 1 FROM ${JOB_SCHEMA}.queue`)).rejects.toThrow(/permission denied/);
    });

    // pg-boss as the worker, with migrate: false: starts on the vendored schema, sends and fetches a job.
    const boss = new PgBoss({ connectionString: loginUrl(adminUrl, 'ludy_worker', 'test-worker-pw'), schema: JOB_SCHEMA, migrate: false, createSchema: false, supervise: false });
    boss.on('error', () => {});
    await boss.start();
    try {
      const id = await boss.send(QUEUES.extract, { probe: true });
      const [job] = await boss.fetch<{ probe: boolean }>(QUEUES.extract);
      expect(job?.id).toBe(id);
      expect(job?.data).toEqual({ probe: true });

      for (const exclusiveQueue of [QUEUES.signPdfInspect, QUEUES.signPdfSeal, QUEUES.signPdfSealCsc, QUEUES.signCaReconcile]) {
        const key = `00000000-0000-4000-8000-000000000001:${exclusiveQueue}:00000000-0000-4000-8000-000000000002`;
        const firstId = await boss.send(exclusiveQueue, { orgId: 'o', envelopeId: 'e' }, { singletonKey: key });
        expect(firstId).toBeTruthy();
        expect(await boss.send(exclusiveQueue, { orgId: 'o', envelopeId: 'e' }, { singletonKey: key })).toBeNull();
        const [activeJob] = await boss.fetch(exclusiveQueue);
        expect(activeJob?.id).toBe(firstId);
        expect(await boss.send(exclusiveQueue, { orgId: 'o', envelopeId: 'e' }, { singletonKey: key })).toBeNull();
        await boss.complete(exclusiveQueue, firstId!);
      }
    } finally {
      await boss.stop({ graceful: false });
    }

    // The version row decides whether a vendored upgrade runs, so only migrations write it; pg-boss with
    // migrate: false stamps the maintenance columns (cron, BAM, flow, reindex, monitor back-off).
    await withClient(loginUrl(adminUrl, 'ludy_worker', 'test-worker-pw'), async (worker) => {
      await expect(worker.query(`UPDATE ${JOB_SCHEMA}.version SET version = version + 1`)).rejects.toThrow(/permission denied/);
      await expect(worker.query(`INSERT INTO ${JOB_SCHEMA}.version (version) VALUES (0)`)).rejects.toThrow(/permission denied/);
      await expect(worker.query(`DELETE FROM ${JOB_SCHEMA}.version`)).rejects.toThrow(/permission denied/);
      const { rows } = await worker.query(
        `UPDATE ${JOB_SCHEMA}.version SET cron_on = now(), bam_on = now(), flow_on = now(), reindex_on = now(), monitor_backoff_on = now()
          WHERE version = ${pgBossSchemaVersion()} RETURNING true AS stamped`,
      );
      expect(rows).toEqual([{ stamped: true }]);
    });
  });

  // `pg-boss doctor` in G3 (plan §4.9, #1603): the vendored schema carries Crove's changes (pinned search_path, no
  // CONCURRENTLY, the version guard), so pg-boss's own drift scan, the one its doctor command runs, must still find the
  // tables, columns, constraints, enums, indexes and function bodies the pinned version expects.
  it('has the shape the pinned pg-boss expects (pg-boss doctor), and the scan reports a dropped index', async () => {
    const adminUrl = await createDatabase();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const drift = async () => {
      const boss = new PgBoss({ connectionString: loginUrl(adminUrl, 'ludy_worker', 'test-worker-pw'), schema: JOB_SCHEMA, migrate: false, createSchema: false, supervise: false, schedule: false });
      boss.on('error', () => {});
      await boss.start();
      try {
        return await boss.detectSchemaDrift();
      } finally {
        await boss.stop({ graceful: false });
      }
    };
    const report = await drift();
    expect(report, 'ludy_jobs drifts from the shape the pinned pg-boss expects: fix the vendored migration (pnpm db:vendor:pgboss)').toMatchObject({ ok: true });

    await withClient(adminUrl, (admin) => admin.query(`DROP INDEX ${JOB_SCHEMA}.warning_i1`));
    const broken = await drift();
    expect(broken.ok).toBe(false);
    expect(broken.missing.map((i) => i.name)).toContain('warning_i1');
  });

  it('leaves a schema pg-boss already created at the same version in place', async () => {
    const adminUrl = await createDatabase();
    // Before #25 the migrate role let pg-boss create crove_jobs at runtime; the #3970 core cutover migration renames it to ludy_jobs.
    const legacySchema = 'crove_jobs';
    const boss = new PgBoss({ connectionString: adminUrl, schema: legacySchema, migrate: true, supervise: false, schedule: false });
    boss.on('error', () => {});
    await boss.start();
    await boss.createQueue(QUEUES.extract);
    await boss.stop({ graceful: false });

    await withClient(adminUrl, async (admin) => {
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = '${legacySchema}'::regnamespace AND proconfig IS NULL`);
      expect(rows[0]?.n).toBeGreaterThan(0);
    });

    await migrate({ adminUrl, dir: MIGRATIONS });
    await withClient(adminUrl, async (admin) => {
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${JOB_SCHEMA}.queue`);
      expect(rows[0]?.n).toBe(Object.values(QUEUES).length + SOCIAL_PUBLISH_QUEUES.length + MAIL_QUEUES.length);
      // The functions pg-boss created get the pinned search_path, like the vendored ones.
      const unpinned = await admin.query<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
          WHERE p.pronamespace = '${JOB_SCHEMA}'::regnamespace AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']`,
      );
      expect(unpinned.rows).toEqual([]);
    });
  });

  it('stops on a pre-cutover crove_jobs schema with more than one version row', async () => {
    const adminUrl = await createDatabase();
    const target = pgBossSchemaVersion();
    await withClient(adminUrl, (admin) =>
      admin.query(`CREATE SCHEMA crove_jobs; CREATE TABLE crove_jobs.version (version int PRIMARY KEY); INSERT INTO crove_jobs.version VALUES (${target}), (${target + 1})`),
    );
    await expect(migrate({ adminUrl, dir: MIGRATIONS })).rejects.toThrow(`holds pg-boss schema version ${target}, ${target + 1}`);
  });

  it('stops on a pre-cutover crove_jobs schema at another version', async () => {
    const adminUrl = await createDatabase();
    await withClient(adminUrl, (admin) =>
      admin.query(`CREATE SCHEMA crove_jobs; CREATE TABLE crove_jobs.version (version int PRIMARY KEY); INSERT INTO crove_jobs.version VALUES (${pgBossSchemaVersion() - 1})`),
    );
    await expect(migrate({ adminUrl, dir: MIGRATIONS })).rejects.toThrow(`holds pg-boss schema version ${pgBossSchemaVersion() - 1}`);
  });
});
