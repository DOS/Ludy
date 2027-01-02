// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 50-2 (#14385):
//   - Scheduled trigger sign.seal_cert.expiring_soon and starter template seal_cert_expiring_soon_review
//   - Strictly selects non-secret columns ['mode', 'enabled', 'cert_valid_until'] from ludy_sign.org_seal_config
//     via read-only sign.flow.seal_cert_expiring_eval query (zero nested R0 audit_event writes, #14104)
//   - $0 self-signed default (missing row, self_signed, or enabled = false) stays silent
//   - Valid BYO cert (> 30 days) and null cert_valid_until stay silent
//   - Detects d30 / d14 / d7 / expired buckets and escalates across buckets within the same month
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - Zero secret/PII egress: canary label, CSC URL, credential ID/key/ciphertext/hint, subject,
//     issuer, and serial never appear in eval, sweep, preflight, task, or flow run traces
//   - Disables configSourceText and preserves fallbackTainted parity (false when no custom fallback)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero config changes
//   - Enforces whole-org owner/admin guard, org_app_on('sign') MODULE_DISABLED, cross-org isolation,
//     and EXPORT_TABLES omission
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLES,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import { FLOW_SCHEDULE_TRIGGER_EVENTS, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactSealCertExpiryRunKey,
  signCommands,
  signQueries,
  type FlowSealCertExpiringCandidate,
} from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addIsoDays(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

suite('Ludy Flows Wave 50-2 sign.seal_cert.expiring_soon (#14385)', () => {
  const dbName = `ludy_test_flows_w50_sealcert_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgOff = '';
  let ownerA = '';
  let ownerB = '';
  let ownerOff = '';
  let memberA = '';
  let entityA = '';
  let todayIso = '';
  let periodYm = '';

  const CANARY_SECRETS = {
    label: 'SECRET-LABEL-CANARY-9911',
    cscBaseUrl: 'https://secret-csc-hsm-canary.example.invalid/csc/v2',
    cscCredentialId: 'SECRET-CSC-CRED-ID-9922',
    credentialKeyId: 'SECRET-KEY-ID-9933',
    credentialCiphertext: Buffer.from('SECRET-CIPHERTEXT-BYTES-9944', 'utf8'),
    credentialHint: 'HINT-SECRET-9955',
    certSubject: 'CN=SECRET-SUBJECT-CORP-9966',
    certIssuer: 'CN=SECRET-ISSUER-CA-9977',
    certSerial: 'DEADBEEF-SERIAL-9988',
  };

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function upsertSealConfig(opts: {
    orgId: string;
    mode: 'self_signed' | 'pkcs12' | 'csc';
    enabled: boolean;
    validUntilIso: string | null;
    updatedBy: string;
  }): Promise<void> {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.org_seal_config (
           org_id, mode, enabled, label,
           csc_base_url, csc_credential_id,
           credential_key_id, credential_ciphertext, credential_hint,
           cert_subject, cert_issuer, cert_serial,
           cert_valid_from, cert_valid_until, updated_by
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6,
           $7, $8, $9,
           $10, $11, $12,
           pg_catalog.now() - interval '90 days', $13::timestamptz, $14
         )
         ON CONFLICT (org_id) DO UPDATE SET
           mode = EXCLUDED.mode,
           enabled = EXCLUDED.enabled,
           label = EXCLUDED.label,
           csc_base_url = EXCLUDED.csc_base_url,
           csc_credential_id = EXCLUDED.csc_credential_id,
           credential_key_id = EXCLUDED.credential_key_id,
           credential_ciphertext = EXCLUDED.credential_ciphertext,
           credential_hint = EXCLUDED.credential_hint,
           cert_subject = EXCLUDED.cert_subject,
           cert_issuer = EXCLUDED.cert_issuer,
           cert_serial = EXCLUDED.cert_serial,
           cert_valid_until = EXCLUDED.cert_valid_until,
           updated_by = EXCLUDED.updated_by`,
        [
          opts.orgId,
          opts.mode,
          opts.enabled,
          CANARY_SECRETS.label,
          opts.mode === 'csc' ? CANARY_SECRETS.cscBaseUrl : null,
          opts.mode === 'csc' ? CANARY_SECRETS.cscCredentialId : null,
          opts.mode === 'self_signed' ? null : CANARY_SECRETS.credentialKeyId,
          opts.mode === 'self_signed' ? null : CANARY_SECRETS.credentialCiphertext,
          opts.mode === 'self_signed' ? null : CANARY_SECRETS.credentialHint,
          CANARY_SECRETS.certSubject,
          CANARY_SECRETS.certIssuer,
          CANARY_SECRETS.certSerial,
          opts.validUntilIso,
          opts.updatedBy,
        ],
      );
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...signCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-sealcert-test',
      subject: randomUUID(),
      email: 'sealcert-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-sealcert-test',
      subject: randomUUID(),
      email: 'sealcert-owner-b@example.com',
      name: 'Owner B',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-sealcert-test',
      subject: randomUUID(),
      email: 'sealcert-owner-off@example.com',
      name: 'Owner Off',
    });
    memberA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w50-sealcert-test',
      subject: randomUUID(),
      email: 'sealcert-member-a@example.com',
      name: 'Member A',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'SealCert Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'SealCert Org B')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'SealCert Org Sign Off')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgA, memberA],
      );
      entityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = array_append(array_remove(apps_off, 'sign'), 'sign')
         WHERE org_id = $1`,
        [orgOff],
      );
      todayIso = (
        await c.query<{ d: string }>(`SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d`)
      ).rows[0]!.d;
      periodYm = todayIso.slice(0, 7);
    });
  });

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces self-signed silence, expiry buckets, escalation, zero secret egress, AI-off fallback, MODULE_DISABLED, whole-org guard, cross-org isolation, and EXPORT_TABLES omission', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.seal_cert.expiring_soon');
    expect(EXPORT_TABLES['kernel.automation_flow_run'].from).toContain('sign.seal_cert.expiring_soon');
    expect(EXPORT_TABLES['kernel.automation_flow_step_run'].from).toContain('sign.seal_cert.expiring_soon');

    // Non-system access forbidden.
    await expect(
      worker.query('sign.flow.seal_cert_expiring_eval', {}, { orgId: orgA, actor: asUser(ownerA) }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // No row -> silent.
    const emptyEval = await worker.query<FlowSealCertExpiringCandidate | null>(
      'sign.flow.seal_cert_expiring_eval',
      { asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toBeNull();

    // $0 self-signed default -> silent even with expiring date.
    await upsertSealConfig({
      orgId: orgA,
      mode: 'self_signed',
      enabled: false,
      validUntilIso: `${addIsoDays(todayIso, 3)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    expect(
      await worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Disabled BYO config -> silent.
    await upsertSealConfig({
      orgId: orgA,
      mode: 'pkcs12',
      enabled: false,
      validUntilIso: `${addIsoDays(todayIso, 3)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    expect(
      await worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Enabled BYO with null date or >30 days remaining -> silent.
    await upsertSealConfig({
      orgId: orgA,
      mode: 'pkcs12',
      enabled: true,
      validUntilIso: null,
      updatedBy: ownerA,
    });
    expect(
      await worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    await upsertSealConfig({
      orgId: orgA,
      mode: 'csc',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, 45)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    expect(
      await worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Seed orgB expiring cert to verify cross-org isolation while orgA is valid.
    await upsertSealConfig({
      orgId: orgB,
      mode: 'pkcs12',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, -2)}T00:00:00.000Z`,
      updatedBy: ownerB,
    });
    expect(
      await worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgA, actor: asSystem }),
    ).toBeNull();

    // Org with sign disabled -> MODULE_OFF or null.
    await upsertSealConfig({
      orgId: orgOff,
      mode: 'csc',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, 5)}T00:00:00.000Z`,
      updatedBy: ownerOff,
    });
    await expect(
      worker.query('sign.flow.seal_cert_expiring_eval', { asOfDate: todayIso }, { orgId: orgOff, actor: asSystem }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });

    // Enable expiring CSC cert on orgA (d30 bucket: 25 days left) and verify zero nested R0 audit writes (#14104).
    await upsertSealConfig({
      orgId: orgA,
      mode: 'csc',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, 25)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'sign.flow.seal_cert%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalD30 = await worker.query<FlowSealCertExpiringCandidate | null>(
      'sign.flow.seal_cert_expiring_eval',
      { asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'sign.flow.seal_cert%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditAfter).toBe(auditBefore);
    expect(evalD30).not.toBeNull();
    expect(evalD30!.mode).toBe('csc');
    expect(evalD30!.expiryStatus).toBe('expiring_soon');
    expect(evalD30!.daysUntilExpiry).toBe(25);
    expect(evalD30!.bucket).toBe('d30');
    expect(evalD30!.thirtyDayCount).toBe(1);
    expect(evalD30!.expiringSoonCount).toBe(1);
    expect(evalD30!.expiredCount).toBe(0);
    expect(evalD30!.runKey).toBe(compactSealCertExpiryRunKey(orgA, 'd30', periodYm));
    expect(evalD30!.runKey.length).toBeLessThanOrEqual(48);

    const evalJson = JSON.stringify(evalD30);
    for (const secret of [
      CANARY_SECRETS.label,
      CANARY_SECRETS.cscBaseUrl,
      CANARY_SECRETS.cscCredentialId,
      CANARY_SECRETS.credentialKeyId,
      'SECRET-CIPHERTEXT-BYTES-9944',
      CANARY_SECRETS.credentialHint,
      CANARY_SECRETS.certSubject,
      CANARY_SECRETS.certIssuer,
      CANARY_SECRETS.certSerial,
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // Install zero-setup seal_cert_expiring_soon_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'seal_cert_expiring_soon_review', enable: false },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // Schedule sweep emits d30 candidate.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toBe(`sched:${flow.id}:sealcert:${evalD30!.runKey}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);

    // Deferred dispatch -> ai_preflight enforces strict allowlist, disables configSourceText, fallbackTainted false.
    const originalSteps = flow.steps;
    const spoofedSteps = originalSteps.map((s, idx) =>
      idx === 0 ? { ...s, config: { ...s.config, sourceText: 'SPOOFED_CONFIG_SOURCE_TEXT' } } : s,
    );
    await app.execute(
      'kernel.flow.update',
      { flowId: flow.id, steps: spoofedSteps },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${flow.id}:sealcert:preflight-check`,
        rawPayload: {
          ...cand.rawPayload,
          certSerial: 'SPOOFED_SERIAL',
          label: 'SPOOFED_LABEL',
          daysUntilExpiry: 999,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          certIssuer: 'SPOOFED_ISSUER',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    expect(preflight.request.facts['sealCert.bucket']).toBe('d30');
    expect(preflight.request.facts['sealCert.mode']).toBe('csc');
    expect(preflight.request.facts['sealCert.daysUntilExpiry']).toBe(25);
    expect(Object.keys(preflight.request.facts)).not.toContain('sealCert.runKey');

    const preflightJson = JSON.stringify(preflight.request);
    for (const forbidden of [
      'SPOOFED_CONFIG_SOURCE_TEXT',
      'SPOOFED_SERIAL',
      'SPOOFED_LABEL',
      'SPOOFED_ISSUER',
      '999',
      evalD30!.runKey,
      CANARY_SECRETS.label,
      CANARY_SECRETS.cscBaseUrl,
      CANARY_SECRETS.cscCredentialId,
      CANARY_SECRETS.credentialKeyId,
      'SECRET-CIPHERTEXT-BYTES-9944',
      CANARY_SECRETS.credentialHint,
      CANARY_SECRETS.certSubject,
      CANARY_SECRETS.certIssuer,
      CANARY_SECRETS.certSerial,
    ]) {
      expect(preflightJson).not.toContain(forbidden);
    }

    // Restore clean template steps before testing non-deferred AI-off fallback.
    await app.execute(
      'kernel.flow.update',
      { flowId: flow.id, steps: originalSteps },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // Non-deferred AI-off dispatch creates R1 review task + link-only notice, leaves config untouched.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const exportedRuns = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_run'].from} er
             WHERE er.org_id = $1 AND er.trigger_event_type = 'sign.seal_cert.expiring_soon'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const exportedStepRuns = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ${EXPORT_TABLES['kernel.automation_flow_step_run'].from} es
             WHERE es.org_id = $1 AND es.run_id = $2`,
            [orgA, completed.runId!],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(exportedRuns).toBe(0);
    expect(exportedStepRuns).toBe(0);

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 3`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('30 ngày');
    expect(tasks[0]!.description).toContain('không tự động thay đổi cấu hình');
    expect(tasks[0]!.description).not.toContain(CANARY_SECRETS.certSerial);
    expect(tasks[0]!.description).not.toContain(CANARY_SECRETS.label);

    const stepFallbackRow = await admin(async (c) =>
      (
        await c.query<{ execution_mode: string; tainted_output: boolean }>(
          `SELECT execution_mode, tainted_output FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'summarize_seal_cert_expiring'`,
          [orgA, completed.runId!],
        )
      ).rows[0]!,
    );
    expect(stepFallbackRow.execution_mode).toBe('ai_fallback');
    expect(stepFallbackRow.tainted_output).toBe(false);

    // Same bucket (d30) is deduped on next sweep.
    const sweepDup = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepDup.candidates).toHaveLength(0);

    // Stale preferredBucket rejected on dispatch.
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${flow.id}:sealcert:stale-d7-test`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'd7' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // Escalation: moving cert to 12 days left emits d14 immediately; expired emits expired immediately.
    await upsertSealConfig({
      orgId: orgA,
      mode: 'csc',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, 12)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    const sweepD14 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepD14.candidates).toHaveLength(1);
    expect(sweepD14.candidates[0]!.idempotencyKey).toContain(`:d14:${periodYm}`);

    await upsertSealConfig({
      orgId: orgA,
      mode: 'pkcs12',
      enabled: true,
      validUntilIso: `${addIsoDays(todayIso, -1)}T00:00:00.000Z`,
      updatedBy: ownerA,
    });
    const sweepExpired = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepExpired.candidates).toHaveLength(1);
    expect(sweepExpired.candidates[0]!.idempotencyKey).toContain(`:expired:${periodYm}`);

    // Regression: cert expiring strictly between 00:00:00Z and now() on the same UTC day
    // must classify identically on sweep and dispatch (never skewed to 00:00:00Z / d7).
    const sameDayExpiredIso = await admin(async (c) => {
      const res = await c.query<{ ts: string }>(
        `SELECT (
           (pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
           + ((pg_catalog.now() - (pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) / 2)
         )::text AS ts`,
      );
      return new Date(res.rows[0]!.ts).toISOString();
    });
    await upsertSealConfig({
      orgId: orgA,
      mode: 'pkcs12',
      enabled: true,
      validUntilIso: sameDayExpiredIso,
      updatedBy: ownerA,
    });
    const sameDayDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${flow.id}:sealcert:same-day-clock-parity`,
        rawPayload: {
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'expired',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(sameDayDispatch.status).toBe('succeeded');

    // Member-owned flow fails closed on sweep and dispatch.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow SET enabled_by = $1 WHERE org_id = $2 AND id = $3`,
        [memberA, orgA, flow.id],
      );
    });
    const memberSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(memberSweep.candidates).toHaveLength(0);
    const memberDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${flow.id}:sealcert:member-blocked`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'expired' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(memberDispatch.status).toBe('blocked');

    // Whole-org guard: archive org-wide copy before installing entity-scoped copy, which fails closed.
    await app.execute('kernel.flow.archive', { flowId: flow.id }, { orgId: orgA, actor: asUser(ownerA) });
    const entityFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'seal_cert_expiring_soon_review', enable: false, legalEntityId: entityA },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entityEnabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: entityFlow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entitySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: entityEnabled.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(entitySweep.candidates).toHaveLength(0);
    const entityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: entityEnabled.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${entityEnabled.id}:sealcert:entity-blocked`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'expired' },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(entityDispatch.status).toBe('blocked');

    // Module off dispatch returns MODULE_DISABLED.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'sign') WHERE org_id = $1`,
        [orgOff],
      );
    });
    const offInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'seal_cert_expiring_soon_review', enable: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    const offEnabled = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: offInstalled.id },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(array_remove(apps_off, 'sign'), 'sign') WHERE org_id = $1`,
        [orgOff],
      );
    });
    const offDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: offEnabled.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.seal_cert.expiring_soon',
        idempotencyKey: `sched:${offEnabled.id}:sealcert:module-off`,
        rawPayload: { asOfDate: todayIso, period: periodYm, bucket: 'd7' },
      },
      { orgId: orgOff, actor: asSystem },
    );
    expect(offDispatch.status).toBe('skipped');
    expect(offDispatch.reasonCode).toBe('MODULE_DISABLED');
  });
});
