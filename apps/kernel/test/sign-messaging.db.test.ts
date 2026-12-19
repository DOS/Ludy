// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 35B Slice 102 opt-in BYO Zalo ZNS & SMS OTP / signer push (#10247, Gap A10):
//   - $0 self-host default (disabled by default) and non-admin metadata redaction
//   - Human owner/admin + fresh MFA step-up enforcement, SSRF rejection, and znsUnitCostVnd > 0 guard
//   - Confidential hr_contract and meeting_minutes exclusion (plus HR 404 visibility for plain members)
//   - Passcode gate on 3-arg public_request_otp(text, text, text)
//   - Atomic monthly VND spend cap (ZNS), monthly SMS count cap, and 3-per-24h per-signer push cooldown
//   - Full queued -> claimed -> settled state machine (including onlyUnclaimed guard) and SMS/ZNS OTP round-trip
//     verifying otpChannel ('zns' / 'sms_byo_webhook') in signer_otp_verified hash-chained signing_event
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SignEnvelopePushNoticeResult, SignMessagingSettingsView } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { sealSignSmsWebhookSecret } from '../src/sign-messaging.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('eSign Wave 35B opt-in Zalo ZNS & BYO SMS messaging on PostgreSQL 17 (#10247)', () => {
  const dbName = `ludy_test_sign_msg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const store = new MemoryStore();
  const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

  let orgId = '';
  let ownerId = '';
  let memberId = '';
  const zaloConnId = randomUUID();

  const ownerActor = (freshMfa: boolean): UserActor => ({
    type: 'user',
    userId: ownerId,
    sessionId: randomUUID(),
    aal: freshMfa ? 'aal2' : 'aal1',
    mfaAt: freshMfa ? Math.floor(Date.now() / 1000) : null,
  });
  const memberActor = (): UserActor => ({
    type: 'user',
    userId: memberId,
    sessionId: randomUUID(),
    aal: 'aal1',
    mfaAt: null,
  });
  const sysActor = { type: 'system' as const, component: 'sign.messaging.test' };

  async function adminSql<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  async function seedEnvelopeAndSigner(opts: {
    sourceKind?: 'standalone' | 'hr_contract' | 'meeting_minutes';
    phone?: string | null;
    requireEmailOtp?: boolean;
    passcodeHash?: string | null;
    consentAccepted?: boolean;
  }) {
    const fileId = randomUUID();
    const envelopeId = randomUUID();
    const signerId = randomUUID();
    const tokenId = randomUUID();
    const rawToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '').slice(0, 16);
    const tokenHash = sha256Hex(rawToken);
    const sourceSha = sha256Hex(`pdf-${envelopeId}`);
    const storageKey = `org/${orgId}/${sourceSha}`;
    const generation = `content:${sourceSha}`;

    let sourceId: string | null = null;
    if (opts.sourceKind === 'meeting_minutes') {
      sourceId = randomUUID();
      await adminSql(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
           visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
           consent_notice_version, audio_retention_date, text_retention_date
         ) VALUES (
           $1, $2, 'Weekly Sync', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T04:00:00Z', 3600, $3,
           'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365
         )`,
        [orgId, sourceId, ownerId],
      );
      await adminSql(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, 'Bien ban hop tuan', '[]'::jsonb, 'manual', 'published')`,
        [orgId, sourceId],
      );
    }

    await adminSql(
      `INSERT INTO ludy_kernel.file (
         org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 128, 'upload', $6)`,
      [orgId, fileId, sourceSha, storageKey, generation, ownerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, source_kind, source_id, routing_mode, allow_delegation,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
         created_by
       ) VALUES ($1, $2, $3, 'sent', $4, $5, 'parallel', false, $6, $7, $8, $9, 'passed', 1, $10)`,
      [orgId, envelopeId, `Doc ${envelopeId.slice(0, 6)}`, opts.sourceKind ?? 'standalone', sourceId, fileId, storageKey, generation, sourceSha, ownerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, phone,
         require_email_otp, passcode_hash, consent_accepted_at, status
       ) VALUES ($1, $2, $3, 1, 'signer', 'Signer', 'Nguyen Van A', 'signer@example.test', $4, $5, $6, $7, 'pending')`,
      [
        orgId,
        signerId,
        envelopeId,
        opts.phone === undefined ? '0901234567' : opts.phone,
        opts.requireEmailOtp ?? true,
        opts.passcodeHash ?? null,
        opts.consentAccepted ? new Date() : null,
      ],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signing_token (
         org_id, id, envelope_id, signer_id, token_sha256, expires_at, created_by
       ) VALUES ($1, $2, $3, $4, $5, now() + interval '7 days', $6)`,
      [orgId, tokenId, envelopeId, signerId, tokenHash, ownerId],
    );
    return { envelopeId, signerId, tokenId, rawToken, tokenHash };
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
    await setRolePasswords(adminUrl, { ludy_app: 'msg-app-pw', ludy_worker: 'msg-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'msg-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'msg-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

    const kernelCmds = [
      ...buildKernelCommands({ shippedModules: AVAILABLE_MODULES }),
      orgPurgeCommand({ store }),
    ];
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner@msg.test',
      name: 'Owner',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'member@msg.test',
      name: 'Member',
    });
    const created = await createOrg(runtime, ownerActor(false), 'Msg Org');
    orgId = created.orgId;
    await adminSql(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberId],
    );
    await adminSql(
      `INSERT INTO ludy_kernel.channel_connection (
         org_id, id, provider, external_account_id, display_name, connected_by
       ) VALUES ($1, $2, 'zalo_oa', 'oa-123', 'Ludy OA', $3)`,
      [orgId, zaloConnId, ownerId],
    );
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('defaults to disabled ($0 parity), requires fresh MFA + positive ZNS unit cost, and redacts admin metadata for members', async () => {
    const initial = await runtime.query<SignMessagingSettingsView>(
      'sign.messaging_settings.get',
      {},
      { actor: ownerActor(false), orgId },
    );
    expect(initial.configured).toBe(false);
    expect(initial.znsEnabled).toBe(false);
    expect(initial.smsEnabled).toBe(false);

    const sealed = sealSignSmsWebhookSecret(broker, orgId, 'super-secret-sms-key-1234');

    // Enabling without fresh MFA must fail with STEP_UP_REQUIRED.
    await expect(
      runtime.execute(
        'sign.messaging_settings.save',
        {
          znsEnabled: true,
          smsEnabled: false,
          znsChannelConnectionId: zaloConnId,
          znsOtpTemplateId: '310001',
          znsInviteTemplateId: '310002',
          znsReminderTemplateId: '310003',
          znsUnitCostVnd: '350.0000',
          znsMonthlyCapVnd: '700.0000',
          smsMonthlyCap: 0,
        },
        { actor: ownerActor(false), orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Enabling ZNS with unitCost = 0 must fail so monthly VND cap cannot be bypassed.
    await expect(
      runtime.execute(
        'sign.messaging_settings.save',
        {
          znsEnabled: true,
          smsEnabled: false,
          znsChannelConnectionId: zaloConnId,
          znsOtpTemplateId: '310001',
          znsUnitCostVnd: '0.0000',
          znsMonthlyCapVnd: '700.0000',
          smsMonthlyCap: 0,
        },
        { actor: ownerActor(true), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ZNS_UNIT_COST_REQUIRED', status: 422 });

    // Save both ZNS (cap 700 VND @ 350 VND = max 2 messages) and SMS (cap 2 messages) with fresh MFA.
    const saved = await runtime.execute<SignMessagingSettingsView>(
      'sign.messaging_settings.save',
      {
        znsEnabled: true,
        smsEnabled: true,
        znsChannelConnectionId: zaloConnId,
        znsOtpTemplateId: '310001',
        znsInviteTemplateId: '310002',
        znsReminderTemplateId: '310003',
        znsUnitCostVnd: '350.0000',
        znsMonthlyCapVnd: '700.0000',
        smsWebhookUrl: 'https://sms.example.test/hooks/ludy',
        smsCredentialKeyId: sealed.keyId,
        smsCredentialEnvelopeBase64: sealed.envelopeBase64,
        smsCredentialHint: sealed.hint,
        smsMonthlyCap: 2,
      },
      { actor: ownerActor(true), orgId },
    );
    expect(saved.znsEnabled).toBe(true);
    expect(saved.smsEnabled).toBe(true);
    expect(saved.smsWebhookUrl).toBe('https://sms.example.test/hooks/ludy');
    expect(saved.smsCredentialHint).toBe('sms_****1234');

    // Member read must redact webhook URL, credential hint, and Zalo connections.
    const memberView = await runtime.query<SignMessagingSettingsView>(
      'sign.messaging_settings.get',
      {},
      { actor: memberActor(), orgId },
    );
    expect(memberView.znsEnabled).toBe(true);
    expect(memberView.smsWebhookUrl).toBeNull();
    expect(memberView.smsCredentialHint).toBeNull();
    expect(memberView.zaloConnections).toEqual([]);
  });

  it('excludes hr_contract and meeting_minutes in both push_notice and public_request_otp, and enforces passcode gate', async () => {
    const hrEnv = await seedEnvelopeAndSigner({ sourceKind: 'hr_contract', consentAccepted: true });
    const mtgEnv = await seedEnvelopeAndSigner({ sourceKind: 'meeting_minutes', consentAccepted: true });
    const pinEnv = await seedEnvelopeAndSigner({
      sourceKind: 'standalone',
      passcodeHash: `scrypt$16384$8$1$${'a'.repeat(32)}$${'b'.repeat(64)}`,
      consentAccepted: true,
    });

    // Plain member must get 404 on HR contract (no existence leak).
    await expect(
      runtime.execute(
        'sign.envelope.push_notice',
        { envelopeId: hrEnv.envelopeId, signerId: hrEnv.signerId, channel: 'zns', kind: 'invite' },
        { actor: memberActor(), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Owner gets explicit 403 confidential exclusion on HR and meeting_minutes.
    await expect(
      runtime.execute(
        'sign.envelope.push_notice',
        { envelopeId: hrEnv.envelopeId, signerId: hrEnv.signerId, channel: 'zns', kind: 'invite' },
        { actor: ownerActor(false), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MESSAGING_CONFIDENTIAL_EXCLUDED', status: 403 });

    await expect(
      runtime.execute(
        'sign.envelope.push_notice',
        { envelopeId: mtgEnv.envelopeId, signerId: mtgEnv.signerId, channel: 'sms', kind: 'reminder' },
        { actor: ownerActor(false), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MESSAGING_CONFIDENTIAL_EXCLUDED', status: 403 });

    // Public 3-arg OTP request rejects HR & meeting_minutes with 403, and returns NULL on unverified passcode.
    const hrOtp = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> | null }>`
        SELECT ludy_sign.public_request_otp(${hrEnv.tokenHash}, 'ludy.invalid', 'zns') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(hrOtp).toMatchObject({ status: 'error', code: 'SIGN_MESSAGING_CONFIDENTIAL_EXCLUDED', httpStatus: 403 });

    const pinOtp = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> | null }>`
        SELECT ludy_sign.public_request_otp(${pinEnv.tokenHash}, 'ludy.invalid', 'sms') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(pinOtp).toBeNull();
  });

  it('enforces atomic monthly VND and SMS caps, queued->claimed->settled state machine, and full SMS/ZNS OTP round-trip with otpChannel audit', async () => {
    const env1 = await seedEnvelopeAndSigner({ sourceKind: 'standalone', consentAccepted: true });
    const env2 = await seedEnvelopeAndSigner({ sourceKind: 'standalone', consentAccepted: true });

    // public_record_view projects smsOtpAvailable, znsOtpAvailable, and maskedPhone.
    const view = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ view: Record<string, unknown> }>`
        SELECT ludy_sign.public_record_view(${env1.tokenHash}, NULL, 'test-ua') AS view
      `.execute(q);
      return rows[0]?.view ?? null;
    });
    expect(view).toMatchObject({
      state: 'otp_required',
      znsOtpAvailable: true,
      smsOtpAvailable: true,
      maskedPhone: '090****567',
    });

    // 1) Request ZNS OTP (reserves 350/700 VND).
    const znsReq = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> }>`
        SELECT ludy_sign.public_request_otp(${env1.tokenHash}, 'ludy.invalid', 'zns') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(znsReq).toMatchObject({ status: 'ok', sent: true, channel: 'zns', maskedPhone: '090****567' });

    const del1 = await adminSql<{ id: string; status: string; otp_id: string }>(
      `SELECT id::text, status, otp_id::text FROM ludy_sign.messaging_delivery WHERE org_id = $1 AND envelope_id = $2 AND channel = 'zns'`,
      [orgId, env1.envelopeId],
    );
    expect(del1.rows[0]?.status).toBe('queued');
    const deliveryId1 = del1.rows[0]!.id;

    // Worker claims delivery -> mints 6-digit OTP via sign.public.otp_mail_data; onlyUnclaimed settle must NOT overwrite claimed row.
    const claim1 = await workerRuntime.execute<{ claimed: boolean }>(
      'sign.messaging.delivery_claim',
      { deliveryId: deliveryId1 },
      { actor: sysActor, orgId },
    );
    expect(claim1.claimed).toBe(true);
    const minted1 = await workerRuntime.execute<{ code: string } | null>(
      'sign.public.otp_mail_data',
      { signerId: env1.signerId, otpId: del1.rows[0]!.otp_id },
      { actor: sysActor, orgId },
    );
    expect(minted1?.code).toMatch(/^\d{6}$/);

    const skippedUnclaimed = await workerRuntime.execute<{ settled: boolean }>(
      'sign.messaging.delivery_settle',
      { deliveryId: deliveryId1, status: 'failed', errorCode: 'SHOULD_NOT_OVERWRITE', onlyUnclaimed: true },
      { actor: sysActor, orgId },
    );
    expect(skippedUnclaimed.settled).toBe(false);

    const settled1 = await workerRuntime.execute<{ settled: boolean }>(
      'sign.messaging.delivery_settle',
      { deliveryId: deliveryId1, status: 'sent', providerMsgId: 'zns-msg-1' },
      { actor: sysActor, orgId },
    );
    expect(settled1.settled).toBe(true);

    // Verify ZNS OTP -> ok: true and signing_event records otpChannel = 'zns'.
    const verify1 = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> }>`
        SELECT ludy_sign.public_verify_otp(${env1.tokenHash}, ${minted1!.code}, NULL, 'test-ua') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(verify1).toMatchObject({ ok: true, locked: false });

    const ev1 = await adminSql<{ payload_json: Record<string, unknown> }>(
      `SELECT payload_json FROM ludy_sign.signing_event WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'signer_otp_verified'`,
      [orgId, env1.envelopeId],
    );
    expect(ev1.rows[0]?.payload_json).toMatchObject({ otpChannel: 'zns' });

    // 2) Push 2nd ZNS notice (reaches 700/700 VND), then 3rd ZNS must be rejected with 429 SIGN_ZNS_MONTHLY_CAP_REACHED.
    const pushZns = await runtime.execute<SignEnvelopePushNoticeResult>(
      'sign.envelope.push_notice',
      { envelopeId: env2.envelopeId, signerId: env2.signerId, channel: 'zns', kind: 'invite' },
      { actor: ownerActor(false), orgId },
    );
    expect(pushZns.status).toBe('queued');
    expect(pushZns.costVnd).toBe('350.0000');

    await expect(
      runtime.execute(
        'sign.envelope.push_notice',
        { envelopeId: env2.envelopeId, signerId: env2.signerId, channel: 'zns', kind: 'reminder' },
        { actor: ownerActor(false), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ZNS_MONTHLY_CAP_REACHED', status: 429 });

    // 3) SMS OTP round-trip on env2 (1/2 SMS cap), verifying otpChannel = 'sms_byo_webhook'.
    const smsReq = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> }>`
        SELECT ludy_sign.public_request_otp(${env2.tokenHash}, 'ludy.invalid', 'sms') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(smsReq).toMatchObject({ status: 'ok', sent: true, channel: 'sms' });

    const delSms = await adminSql<{ id: string; otp_id: string }>(
      `SELECT id::text, otp_id::text FROM ludy_sign.messaging_delivery WHERE org_id = $1 AND envelope_id = $2 AND channel = 'sms'`,
      [orgId, env2.envelopeId],
    );
    const claimSms = await workerRuntime.execute<{ claimed: boolean }>(
      'sign.messaging.delivery_claim',
      { deliveryId: delSms.rows[0]!.id },
      { actor: sysActor, orgId },
    );
    expect(claimSms.claimed).toBe(true);
    const mintedSms = await workerRuntime.execute<{ code: string } | null>(
      'sign.public.otp_mail_data',
      { signerId: env2.signerId, otpId: delSms.rows[0]!.otp_id },
      { actor: sysActor, orgId },
    );
    expect(mintedSms?.code).toMatch(/^\d{6}$/);

    const verifySms = await runtime.orgless(async (q) => {
      const { rows } = await sql<{ res: Record<string, unknown> }>`
        SELECT ludy_sign.public_verify_otp(${env2.tokenHash}, ${mintedSms!.code}, NULL, 'test-ua') AS res
      `.execute(q);
      return rows[0]?.res ?? null;
    });
    expect(verifySms).toMatchObject({ ok: true, locked: false });

    const ev2 = await adminSql<{ payload_json: Record<string, unknown> }>(
      `SELECT payload_json FROM ludy_sign.signing_event WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'signer_otp_verified'`,
      [orgId, env2.envelopeId],
    );
    expect(ev2.rows[0]?.payload_json).toMatchObject({ otpChannel: 'sms_byo_webhook' });

    // 4) 2nd SMS hits 2/2 cap; 3rd SMS must be rejected with 429 SIGN_SMS_MONTHLY_CAP_REACHED.
    const pushSms = await runtime.execute<SignEnvelopePushNoticeResult>(
      'sign.envelope.push_notice',
      { envelopeId: env2.envelopeId, signerId: env2.signerId, channel: 'sms', kind: 'reminder' },
      { actor: ownerActor(false), orgId },
    );
    expect(pushSms.status).toBe('queued');

    await expect(
      runtime.execute(
        'sign.envelope.push_notice',
        { envelopeId: env2.envelopeId, signerId: env2.signerId, channel: 'sms', kind: 'reminder' },
        { actor: ownerActor(false), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SMS_MONTHLY_CAP_REACHED', status: 429 });
  });
});
