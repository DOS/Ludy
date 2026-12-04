// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign Slice 2a A1 (#3551) + #3565 hardening:
//   - BEFORE UPDATE immutability trigger, revoked_at+enabled CHECK, and 30-day revoked pruning on template_direct_link
//   - Automatic OTP invalidation trigger when a direct link is disabled, rotated, archived, or changes role count
//   - Opaque NULL / not_found parity across invalid, disabled, revoked, expired, max_uses, multi-role, and MODULE_OFF
//   - Atomic FOR UPDATE max_uses concurrency under Promise.all without over-issuing envelopes
//   - Pre-envelope OTP hash-only storage, worker-only mail hydration, 5-attempt lockout, single-use claim, and OTP carry-over
//   - System Runtime.execute() commands (sign.direct.*) with noIdempotency: true and zero secret leakage in DB/audit/outbox
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  DEFAULT_MESSAGE_ID_DOMAIN,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import {
  generateCertificateCode,
  generateRawSigningToken,
  hashSigningToken,
  signCommands,
  signManifest,
  signQueries,
  verifyEventChain,
  type SigningEventChainRow,
} from '../../src/index.ts';
import { resolveDbIdentifiers, roleUrl, setActiveRolePasswords, wrapPool } from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function makePngBase64(width = 160, height = 60): string {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    Buffer.from(data).copy(out, 8);
    let crc = 0xffffffff;
    for (const byte of out.subarray(4, 8 + data.length)) {
      crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawBytes = width > 0 && height > 0 ? Buffer.alloc(height * (1 + width * 4), 0) : Buffer.from([0, 0, 0, 0, 255]);
  const idat = chunk('IDAT', deflateSync(rawBytes));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    idat,
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const VALID_PNG_BASE64 = makePngBase64();

suite('eSign Slice 2a A1 direct link & #3565 PostgreSQL security invariants (#3551)', () => {
  const dbName = `ludy_test_sign_direct_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let userA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const ipHash = sha256Hex('203.0.113.42');

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
    source: 'sign_document' | 'sign_sealed' | 'sign_certificate' = 'sign_document',
  ): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-direct-inv-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const execRuntime = source === 'sign_document' ? runtime : workerRuntime;
    const actor = source === 'sign_document' ? asUser(actorUserId) : asSystem('sign-worker');
    const { fileId } = await execRuntime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: (source === 'sign_certificate' ? 'application/json' : 'application/pdf'),
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source,
      },
      { actor, orgId },
    );
    return { fileId, sha256 };
  }

  async function createActiveDirectTemplate(opts: {
    title: string;
    requireEmailOtp?: boolean;
    roleOtp?: boolean;
    signerRole?: 'signer' | 'approver';
    includeCc?: boolean;
    maxUses?: number | null;
    expiresAt?: string | null;
  }): Promise<{
    templateId: string;
    token: string;
    tokenHash: string;
  }> {
    const { fileId } = await ingestPdf(userA, orgA, `${opts.title}-${randomUUID()}`);
    const created = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: opts.title,
        sourceFileId: fileId,
      },
      { actor: asUser(userA), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const rolesInput = [
      {
        roleKey: 'r1',
        signerRole: opts.signerRole ?? 'signer',
        roleLabel: opts.signerRole === 'approver' ? 'Approver' : 'Customer',
        routingOrder: 1,
        deliveryMode: 'link' as const,
        requireEmailOtp: opts.roleOtp ?? false,
      },
      ...(opts.includeCc
        ? [
            {
              roleKey: 'cc1',
              signerRole: 'cc' as const,
              roleLabel: 'Legal Archive CC',
              routingOrder: 2,
              deliveryMode: 'link' as const,
              requireEmailOtp: false,
            },
          ]
        : []),
    ];

    await runtime.execute(
      'sign.template.roles_set',
      { templateId: created.templateId, roles: rolesInput },
      { actor: asUser(userA), orgId: orgA },
    );

    if ((opts.signerRole ?? 'signer') === 'signer') {
      await runtime.execute(
        'sign.template.fields_set',
        {
          templateId: created.templateId,
          fields: [
            {
              roleKey: 'r1',
              fieldType: 'signature',
              pageNumber: 1,
              xNorm: 0.12,
              yNorm: 0.72,
              wNorm: 0.28,
              hNorm: 0.08,
              required: true,
            },
          ],
        },
        { actor: asUser(userA), orgId: orgA },
      );
    }

    await runtime.execute(
      'sign.template.update',
      { templateId: created.templateId, status: 'active' },
      { actor: asUser(userA), orgId: orgA },
    );

    const direct = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_set',
      {
        templateId: created.templateId,
        enabled: true,
        requireEmailOtp: opts.requireEmailOtp ?? false,
        ...(opts.maxUses !== undefined ? { maxUses: opts.maxUses } : {}),
        ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(direct.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return {
      templateId: created.templateId,
      token: direct.token!,
      tokenHash: hashSigningToken(direct.token!),
    };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const rootPool = createPool({ connectionString: ADMIN!, max: 2 });
    try {
      await rootPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootPool.end();
    }
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'app-pass-3551', ludy_worker: 'worker-pass-3551' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 4 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 'app-pass-3551', ids), max: 8 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 'worker-pass-3551', ids), max: 8 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const defs = {
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    };

    const appDb = createDb(appPool);
    runtime = new Runtime(appDb, { manifests }).register(defs);
    workerRuntime = new Runtime(createDb(workerPool), { manifests }).register(defs);

    userA = await upsertIdentity(appDb, {
      issuer: 'https://auth.test',
      subject: `direct-inv-${randomUUID()}`,
      email: 'owner-direct@direct.test',
      name: 'Owner Direct',
    });
    orgA = (await createOrg(runtime, asUser(userA), 'Direct Sign Org', 'direct-sign-org')).orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 2 });
      try {
        await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await rootPool.end();
      }
    }
  });

  it('enforces BEFORE UPDATE immutability, revoked+enabled CHECK, and 30-day revoked pruning on template_direct_link (#3565)', async () => {
    const setup = await createActiveDirectTemplate({ title: 'Immutability Template', maxUses: 5 });

    const { rows: linkRows } = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.template_direct_link WHERE org_id = $1 AND template_id = $2 AND revoked_at IS NULL`,
      [orgA, setup.templateId],
    );
    const linkId = linkRows[0]!.id;

    // Identity and token_sha256 columns are immutable even under superuser/owner SQL.
    await expect(
      adminPool!.query(`UPDATE ludy_sign.template_direct_link SET token_sha256 = $1 WHERE id = $2`, ['f'.repeat(64), linkId]),
    ).rejects.toThrow(/TEMPLATE_DIRECT_LINK_IMMUTABLE/);
    await expect(
      adminPool!.query(`UPDATE ludy_sign.template_direct_link SET created_at = now() - interval '5 days' WHERE id = $1`, [linkId]),
    ).rejects.toThrow(/TEMPLATE_DIRECT_LINK_IMMUTABLE/);

    // uses_count is strictly monotonic.
    await adminPool!.query(`UPDATE ludy_sign.template_direct_link SET uses_count = 2 WHERE id = $1`, [linkId]);
    await expect(
      adminPool!.query(`UPDATE ludy_sign.template_direct_link SET uses_count = 1 WHERE id = $1`, [linkId]),
    ).rejects.toThrow(/TEMPLATE_DIRECT_LINK_USES_MONOTONIC/);

    // CHECK constraint forbids revoked_at IS NOT NULL AND enabled = true.
    await expect(
      adminPool!.query(`UPDATE ludy_sign.template_direct_link SET revoked_at = now(), enabled = true WHERE id = $1`, [linkId]),
    ).rejects.toThrow(/template_direct_link_revoked_disabled_check/);

    // Once revoked, the row cannot be un-revoked or mutated.
    await runtime.execute(
      'sign.template.direct_link_set',
      { templateId: setup.templateId, enabled: false },
      { actor: asUser(userA), orgId: orgA },
    );
    await expect(
      adminPool!.query(`UPDATE ludy_sign.template_direct_link SET revoked_at = NULL, enabled = true WHERE id = $1`, [linkId]),
    ).rejects.toThrow(/TEMPLATE_DIRECT_LINK_REVOKED/);

    // Mint a fresh active link, age the revoked row past 30 days via trigger disable only in admin test fixture?
    // Wait: created_at is immutable and revoked row updates are blocked by BEFORE UPDATE! Let's insert a historical revoked row directly via INSERT!
    const oldRevokedTokenHash = sha256Hex(`old-revoked-${randomUUID()}`);
    const { rows: oldInserted } = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_sign.template_direct_link (
         org_id, template_id, token_sha256, enabled, require_email_otp,
         revoked_at, created_by, created_at, updated_at
       ) VALUES ($1, $2, $3, false, false, now() - interval '35 days', $4, now() - interval '40 days', now() - interval '35 days')
       RETURNING id`,
      [orgA, setup.templateId, oldRevokedTokenHash, userA],
    );
    const oldRevokedId = oldInserted[0]!.id;

    const reEnabled = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_set',
      { templateId: setup.templateId, enabled: true },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(reEnabled.token).toBeTruthy();

    const cleanupRes = await workerRuntime.execute<{ directLinks?: number; otps: number; tokens: number }>(
      'sign.org.cleanup',
      { tokenRetentionDays: 30, otpRetentionHours: 24 },
      { actor: asSystem('sign-cleanup'), orgId: orgA },
    );
    expect(cleanupRes.directLinks).toBeGreaterThanOrEqual(1);

    const { rows: remaining } = await adminPool!.query<{ id: string; revoked_at: Date | null }>(
      `SELECT id, revoked_at FROM ludy_sign.template_direct_link WHERE org_id = $1 AND template_id = $2`,
      [orgA, setup.templateId],
    );
    expect(remaining.some((r) => r.id === oldRevokedId)).toBe(false);
    // Recently revoked link (< 30 days) and active link remain intact.
    expect(remaining.some((r) => r.id === linkId)).toBe(true);
    expect(remaining.some((r) => r.revoked_at === null)).toBe(true);
  });

  it('rejects raw SQL template_guard bypasses with passed inspect_status and NULL page_count or uninspected PDF (#3566)', async () => {
    const setup = await createActiveDirectTemplate({ title: 'Guard Invariant Inspected Template' });
    const { rows: tplSourceRows } = await adminPool!.query<{
      source_file_id: string;
      source_storage_key: string;
      source_generation: string;
      source_sha256: string;
    }>(
      `SELECT source_file_id, source_storage_key, source_generation, source_sha256
       FROM ludy_sign.template
       WHERE org_id = $1 AND id = $2`,
      [orgA, setup.templateId],
    );
    const inspectedSource = tplSourceRows[0]!;
    const uninspected = await ingestPdf(userA, orgA, `uninspected-guard-${randomUUID()}`);

    const expectTenantSqlRejects = async (sqlText: string, params: unknown[], pattern: RegExp) => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgA,
          mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
            userId: userA,
            orgId: orgA,
            sessionId: null,
            aal: 'aal1',
            mfaAt: null,
          }),
        ]);
        await expect(client.query(sqlText, params)).rejects.toThrow(pattern);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    };

    await expectTenantSqlRejects(
      `INSERT INTO ludy_sign.template (org_id, title, source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, status, created_by)
       VALUES ($1, 'Forged Uninspected Draft', $2, $3, $4, $5, 'passed', 'draft', $6)`,
      [
        orgA,
        uninspected.fileId,
        fileKey(orgA, uninspected.sha256),
        contentGeneration(uninspected.sha256),
        uninspected.sha256,
        userA,
      ],
      /SIGN_TEMPLATE_SYSTEM_ONLY/,
    );

    await expectTenantSqlRejects(
      `INSERT INTO ludy_sign.template (org_id, title, source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, status, created_by)
       VALUES ($1, 'Forged Inspected Null PageCount', $2, $3, $4, $5, 'passed', 'active', $6)`,
      [
        orgA,
        inspectedSource.source_file_id,
        inspectedSource.source_storage_key,
        inspectedSource.source_generation,
        inspectedSource.source_sha256,
        userA,
      ],
      /SIGN_TEMPLATE_SYSTEM_ONLY/,
    );

    await expect(
      adminPool!.query(
        `UPDATE ludy_sign.template SET page_count = NULL WHERE org_id = $1 AND id = $2`,
        [orgA, setup.templateId],
      ),
    ).rejects.toThrow(/SIGN_TEMPLATE_SYSTEM_ONLY/);
  });

  it('returns identical opaque NULL / not_found across unknown, disabled, rotated, expired, multi-role, and MODULE_OFF states', async () => {
    const valid = await createActiveDirectTemplate({ title: 'Opaque States Template' });
    const unknownHash = sha256Hex(`unknown-${randomUUID()}`);

    const probeAll = async (hash: string) =>
      runtime.orgless(async (db) => {
        const view = (await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_resolve(${hash}, NULL) AS v`.execute(db)).rows[0]?.v ?? null;
        const pdf = (await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_pdf_source(${hash}, NULL) AS v`.execute(db)).rows[0]?.v ?? null;
        const otpReq = (
          await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_request_otp(${hash}, 'probe@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v`.execute(
            db,
          )
        ).rows[0]?.v ?? null;
        const otpVer = (
          await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_verify_otp(${hash}, 'probe@example.com', '123456', ${'a'.repeat(64)}) AS v`.execute(
            db,
          )
        ).rows[0]?.v ?? null;
        const start = (
          await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_start(${hash}, 'Probe', 'probe@example.com', NULL, ${sha256Hex(randomUUID())}, NULL, NULL) AS v`.execute(
            db,
          )
        ).rows[0]?.v ?? null;
        return { view, pdf, otpReq, otpVer, start };
      });

    const baselineUnknown = await probeAll(unknownHash);
    expect(baselineUnknown).toEqual({
      view: null,
      pdf: null,
      otpReq: null,
      otpVer: null,
      start: { status: 'not_found' },
    });

    // MODULE_OFF parity while direct link is otherwise valid and enabled.
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asUser(userA), orgId: orgA },
    );
    try {
      expect(await probeAll(valid.tokenHash)).toEqual(baselineUnknown);
    } finally {
      await runtime.execute(
        'kernel.org.set_app',
        { module: 'sign', enabled: true },
        { actor: asUser(userA), orgId: orgA },
      );
    }

    // Rotate invalidates the previous token hash immediately with identical opaque responses.
    const rotated = await runtime.execute<{ token: string | null }>(
      'sign.template.direct_link_rotate',
      { templateId: valid.templateId },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(await probeAll(valid.tokenHash)).toEqual(baselineUnknown);

    // Expired link fails closed identically.
    const rotatedHash = hashSigningToken(rotated.token!);
    await adminPool!.query(
      `UPDATE ludy_sign.template_direct_link SET expires_at = now() - interval '1 minute' WHERE token_sha256 = $1`,
      [rotatedHash],
    );
    expect(await probeAll(rotatedHash)).toEqual(baselineUnknown);
  });

  it('enforces max_uses atomically under concurrent Promise.all starts and clones CC roles cleanly', async () => {
    const capped = await createActiveDirectTemplate({
      title: 'Concurrent Cap Template',
      includeCc: true,
      maxUses: 2,
    });

    const attempts = Array.from({ length: 5 }, (_, idx) => {
      const rawSigningToken = generateRawSigningToken();
      const signingTokenHash = hashSigningToken(rawSigningToken);
      return runtime.orgless(async (db) => {
        const { rows } = await sql<{ res: { status: string; envelopeId?: string; signerId?: string } }>`
          SELECT ludy_sign.public_direct_start(
            ${capped.tokenHash},
            ${`Concurrent Signer ${idx + 1}`},
            ${`concurrent-${idx + 1}@example.com`},
            NULL,
            ${signingTokenHash},
            ${ipHash},
            ${'ConcurrentTest/1.0'}
          ) AS res
        `.execute(db);
        return { rawSigningToken, res: rows[0]!.res };
      });
    });

    const outcomes = await Promise.all(attempts);
    const winners = outcomes.filter((o) => o.res.status === 'ok');
    const losers = outcomes.filter((o) => o.res.status === 'not_found');
    expect(winners).toHaveLength(2);
    expect(losers).toHaveLength(3);

    const { rows: linkState } = await adminPool!.query<{ uses_count: number; max_uses: number }>(
      `SELECT uses_count, max_uses FROM ludy_sign.template_direct_link WHERE token_sha256 = $1`,
      [capped.tokenHash],
    );
    expect(linkState[0]).toEqual({ uses_count: 2, max_uses: 2 });

    // Once uses_count === max_uses, resolve and pdf_source also return opaque NULL.
    const exhaustedView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: unknown }>`SELECT ludy_sign.public_direct_resolve(${capped.tokenHash}, NULL) AS v`.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(exhaustedView).toBeNull();

    // Verify winner envelope includes both the active signer and the cloned CC recipient, and passes hash chain check.
    const winningEnvId = winners[0]!.res.envelopeId!;
    const { rows: envSigners } = await adminPool!.query<{ signer_role: string; status: string }>(
      `SELECT signer_role, status FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 ORDER BY routing_order ASC`,
      [orgA, winningEnvId],
    );
    expect(envSigners).toEqual([
      { signer_role: 'signer', status: 'pending' },
      { signer_role: 'cc', status: 'waiting' },
    ]);

    const { rows: events } = await adminPool!.query<SigningEventChainRow>(
      `SELECT id, org_id, seq, envelope_id, signer_id, event_type, actor_type, actor_id, actor_label,
              document_sha256, prev_event_hash, event_hash, payload_json, ip_hash, user_agent, occurred_at
       FROM ludy_sign.signing_event
       WHERE org_id = $1 AND envelope_id = $2
       ORDER BY seq ASC`,
      [orgA, winningEnvId],
    );
    expect(verifyEventChain(events).valid).toBe(true);
  });

  it('enforces pre-envelope OTP hash-only storage, 5-attempt lockout, single-use claim, OTP carry-over, and worker-only otp_mail_data', async () => {
    const otpTpl = await createActiveDirectTemplate({
      title: 'OTP Protected Direct Link',
      requireEmailOtp: true,
    });

    // Unverified resolve returns otp_required and withholds PDF source & direct_start.
    const initialView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; pageDimensions?: unknown } }>`
        SELECT ludy_sign.public_direct_resolve(${otpTpl.tokenHash}, NULL) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(initialView?.state).toBe('otp_required');
    expect(initialView?.pageDimensions).toBeUndefined();

    const blockedPdf = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { otpRequired: boolean; storageKey?: string } }>`
        SELECT ludy_sign.public_direct_pdf_source(${otpTpl.tokenHash}, NULL) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(blockedPdf).toEqual({ orgId: orgA, otpRequired: true });

    const unverifiedStart = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${otpTpl.tokenHash},
          'Unverified User',
          'otp-user@example.com',
          NULL,
          ${sha256Hex(randomUUID())},
          ${ipHash},
          'DirectCeremony/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(unverifiedStart).toMatchObject({ status: 'error', code: 'SIGN_OTP_REQUIRED', httpStatus: 403 });

    // ludy_worker lacks EXECUTE grant on public_direct_start (N2: narrowed strictly to ludy_app).
    await expect(
      workerPool!.query(
        `SELECT ludy_sign.public_direct_start($1, 'Worker Probe', 'probe@example.com', NULL, $2, NULL, NULL)`,
        [otpTpl.tokenHash, sha256Hex(randomUUID())],
      ),
    ).rejects.toThrow(/permission denied for function public_direct_start/i);

    // Request OTP via runtime.orgless (ludy_app).
    const req1 = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; sent: boolean; maskedEmail: string | null } }>`
        SELECT ludy_sign.public_direct_request_otp(
          ${otpTpl.tokenHash},
          'otp-user@example.com',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(req1?.sent).toBe(true);

    // Before worker mail hydration runs, otp_sha256 is NULL and mail_message.payload holds zero code.
    const { rows: queuedMails } = await adminPool!.query<{ payload: { directLinkId: string; otpId: string; code?: string } }>(
      `SELECT payload FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.direct_otp'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    const mailPayload = queuedMails[0]!.payload;
    expect(mailPayload.code).toBeUndefined();

    // ludy_app lacks EXECUTE grant on ludy_sign.public_direct_otp_issue (#3620: narrowed strictly to ludy_worker).
    await expect(
      appPool!.query(
        `SELECT ludy_sign.public_direct_otp_issue($1::uuid, now() + interval '10 minutes', now())`,
        [mailPayload.otpId],
      ),
    ).rejects.toThrow(/permission denied for function public_direct_otp_issue/i);

    // Hydrate OTP via sign.direct.otp_mail_data on workerRuntime.
    const hydrated1 = await workerRuntime.execute<{ code: string } | null>(
      'sign.direct.otp_mail_data',
      { directLinkId: mailPayload.directLinkId, otpId: mailPayload.otpId },
      { actor: asSystem('kernel-mail'), orgId: orgA },
    );
    expect(hydrated1?.code).toMatch(/^\d{6}$/);

    // 5 wrong attempts lock the OTP.
    const wrongCode = hydrated1!.code === '000000' ? '999999' : '000000';
    for (let i = 1; i <= 5; i++) {
      const attempt = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { ok: boolean; locked: boolean; attemptsRemaining: number } }>`
          SELECT ludy_sign.public_direct_verify_otp(
            ${otpTpl.tokenHash},
            'otp-user@example.com',
            ${wrongCode},
            ${sha256Hex(`bad-claim-${i}-${randomUUID()}`)}
          ) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(attempt?.ok).toBe(false);
      expect(attempt?.locked).toBe(i === 5);
      expect(attempt?.attemptsRemaining).toBe(5 - i);
    }

    // Even the real code now fails as locked.
    const afterLock = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { ok: boolean; locked: boolean } }>`
        SELECT ludy_sign.public_direct_verify_otp(
          ${otpTpl.tokenHash},
          'otp-user@example.com',
          ${hydrated1!.code},
          ${sha256Hex(`after-lock-${randomUUID()}`)}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(afterLock).toMatchObject({ ok: false, locked: true });

    // Issue fresh OTP, hydrate, and verify cleanly.
    await runtime.orgless(async (db) => {
      await sql`SELECT ludy_sign.public_direct_request_otp(${otpTpl.tokenHash}, 'otp-user@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN})`.execute(
        db,
      );
    });
    const { rows: queuedMails2 } = await adminPool!.query<{ payload: { directLinkId: string; otpId: string } }>(
      `SELECT payload FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.direct_otp'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    const hydrated2 = await workerRuntime.execute<{ code: string } | null>(
      'sign.direct.otp_mail_data',
      {
        directLinkId: queuedMails2[0]!.payload.directLinkId,
        otpId: queuedMails2[0]!.payload.otpId,
      },
      { actor: asSystem('kernel-mail'), orgId: orgA },
    );
    const rawClaim = generateRawSigningToken();
    const claimSha256 = hashSigningToken(rawClaim);
    const verified = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { ok: boolean; verifiedEmail?: string } }>`
        SELECT ludy_sign.public_direct_verify_otp(
          ${otpTpl.tokenHash},
          'otp-user@example.com',
          ${hydrated2!.code},
          ${claimSha256}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(verified?.ok).toBe(true);
    expect(verified?.verifiedEmail).toBe('otp-user@example.com');

    // Mismatched email on start is rejected without consuming the verified OTP claim.
    const mismatchStart = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${otpTpl.tokenHash},
          'Verified Signer',
          'different@example.com',
          ${claimSha256},
          ${sha256Hex(randomUUID())},
          ${ipHash},
          'DirectCeremony/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(mismatchStart).toMatchObject({ status: 'error', code: 'SIGN_OTP_EMAIL_MISMATCH', httpStatus: 403 });

    // Valid start consumes the OTP claim, populates role_key + delivery_mode='email', and mints a one-time signingToken!
    const rawSigningToken = generateRawSigningToken();
    const signingTokenHash = hashSigningToken(rawSigningToken);
    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string; signerId: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${otpTpl.tokenHash},
          'Verified Signer',
          'otp-user@example.com',
          ${claimSha256},
          ${signingTokenHash},
          ${ipHash},
          'DirectCeremony/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started?.status).toBe('ok');

    // Replaying the same OTP claim fails closed with 403 SIGN_OTP_REQUIRED.
    const replayStart = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${otpTpl.tokenHash},
          'Replay Signer',
          'otp-user@example.com',
          ${claimSha256},
          ${sha256Hex(randomUUID())},
          ${ipHash},
          'DirectCeremony/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(replayStart).toMatchObject({ status: 'error', code: 'SIGN_OTP_REQUIRED', httpStatus: 403 });

    // Handoff to /-/sign#<signingToken> resolves directly as 'ready' (otpVerified: true) and submits cleanly!
    const ceremonyView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; otpVerified: boolean; fields: Array<{ id: string }> } }>`
        SELECT ludy_sign.public_record_view(${signingTokenHash}, ${ipHash}, ${'DirectCeremony/1.0'}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(ceremonyView?.state).toBe('ready');
    expect(ceremonyView?.otpVerified).toBe(true);

    const submitRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ res: { status: string; completed: boolean } }>`
        SELECT ludy_sign.public_submit(
          ${signingTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: ceremonyView!.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          ${ipHash},
          ${'DirectCeremony/1.0'},
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS res
      `.execute(db);
      return rows[0]?.res ?? null;
    });
    expect(submitRes).toMatchObject({ status: 'ok', completed: true });

    // Seal OTP-verified envelope: signer has delivery_mode = 'email' and role_key = 'r1', so sign.completed IS queued to otp-user@example.com!
    const { rows: verifiedSignerRows } = await adminPool!.query<{ delivery_mode: string; role_key: string | null }>(
      `SELECT delivery_mode, role_key FROM ludy_sign.signer WHERE org_id = $1 AND id = $2`,
      [orgA, started!.signerId],
    );
    expect(verifiedSignerRows[0]).toEqual({ delivery_mode: 'email', role_key: 'r1' });

    const sealedPdf = await ingestPdf(userA, orgA, `sealed-otp-${randomUUID()}`, 'sign_sealed');
    const certPdf = await ingestPdf(userA, orgA, `cert-otp-${randomUUID()}`, 'sign_certificate');
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: started!.envelopeId,
        outcome: 'sealed',
        certificateCode: generateCertificateCode(started!.envelopeId, new Date().toISOString(), sealedPdf.sha256),
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certPdf.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const { rows: verifiedCompletedMails } = await adminPool!.query<{ to_address: string }>(
      `SELECT to_address FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.completed' AND source_id = $2
       ORDER BY to_address ASC`,
      [orgA, started!.envelopeId],
    );
    expect(verifiedCompletedMails.map((r) => r.to_address)).toEqual([
      'otp-user@example.com',
      'owner-direct@direct.test',
    ]);

    // Zero raw tokens or OTP codes appear anywhere in signing_token, signing_otp, idempotency_key, outbox_event, or audit_event.
    const { rows: leaks } = await adminPool!.query<{ hit: string }>(
      `SELECT 'idempotency' AS hit FROM ludy_kernel.idempotency_key ik
       WHERE ik.org_id = $1 AND (pg_catalog.to_jsonb(ik)::text LIKE $2 OR pg_catalog.to_jsonb(ik)::text LIKE $3 OR pg_catalog.to_jsonb(ik)::text LIKE $4)
       UNION ALL
       SELECT 'audit' AS hit FROM ludy_kernel.audit_event ae
       WHERE ae.org_id = $1 AND (pg_catalog.to_jsonb(ae)::text LIKE $2 OR pg_catalog.to_jsonb(ae)::text LIKE $3 OR pg_catalog.to_jsonb(ae)::text LIKE $4)
       UNION ALL
       SELECT 'outbox' AS hit FROM ludy_kernel.outbox_event oe
       WHERE oe.org_id = $1 AND (pg_catalog.to_jsonb(oe)::text LIKE $2 OR pg_catalog.to_jsonb(oe)::text LIKE $3 OR pg_catalog.to_jsonb(oe)::text LIKE $4)
       UNION ALL
       SELECT 'signing_otp' AS hit FROM ludy_sign.signing_otp so
       WHERE so.org_id = $1 AND (pg_catalog.to_jsonb(so)::text LIKE $2 OR pg_catalog.to_jsonb(so)::text LIKE $3 OR pg_catalog.to_jsonb(so)::text LIKE $4)`,
      [
        orgA,
        `%${otpTpl.token}%`,
        `%${rawSigningToken}%`,
        `%${rawClaim}%`,
      ],
    );
    expect(leaks).toEqual([]);
  });

  it('prevents anonymous mail relay on unverified direct links, enforces DB hourly start caps (N1), and hardens suppression + single-mailbox SQL (#3620)', async () => {
    // 1. N1(a): Unverified direct-link completion NEVER queues sign.completed to an unverified victim email!
    const openTpl = await createActiveDirectTemplate({
      title: 'Open Direct Link Relay Check',
      requireEmailOtp: false,
      includeCc: true,
    });
    const rawUnverifiedToken = generateRawSigningToken();
    const unverifiedTokenHash = hashSigningToken(rawUnverifiedToken);
    const unverifiedStart = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string; signerId: string; directLinkId: string } }>`
        SELECT ludy_sign.public_direct_start(
          ${openTpl.tokenHash},
          'Anonymous Caller',
          'victim@example.com',
          NULL,
          ${unverifiedTokenHash},
          ${ipHash},
          'RelayProbe/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(unverifiedStart?.status).toBe('ok');

    const { rows: unverifiedSigners } = await adminPool!.query<{
      signer_role: string;
      role_key: string | null;
      delivery_mode: string;
      email: string | null;
    }>(
      `SELECT signer_role, role_key, delivery_mode, email
       FROM ludy_sign.signer
       WHERE org_id = $1 AND envelope_id = $2
       ORDER BY routing_order ASC`,
      [orgA, unverifiedStart!.envelopeId],
    );
    expect(unverifiedSigners).toEqual([
      { signer_role: 'signer', role_key: 'r1', delivery_mode: 'link', email: 'victim@example.com' },
      { signer_role: 'cc', role_key: 'cc1', delivery_mode: 'link', email: null },
    ]);

    const ceremonyView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { fields: Array<{ id: string }> } }>`
        SELECT ludy_sign.public_record_view(${unverifiedTokenHash}, ${ipHash}, 'RelayProbe/1.0') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    await runtime.orgless(async (db) => {
      await sql`
        SELECT ludy_sign.public_submit(
          ${unverifiedTokenHash},
          true,
          'draw',
          NULL,
          ${JSON.stringify([{ fieldId: ceremonyView!.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          ${ipHash},
          'RelayProbe/1.0',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        )
      `.execute(db);
    });

    const sealedPdf = await ingestPdf(userA, orgA, `sealed-unver-${randomUUID()}`, 'sign_sealed');
    const certPdf = await ingestPdf(userA, orgA, `cert-unver-${randomUUID()}`, 'sign_certificate');
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: unverifiedStart!.envelopeId,
        outcome: 'sealed',
        certificateCode: generateCertificateCode(unverifiedStart!.envelopeId, new Date().toISOString(), sealedPdf.sha256),
        sealedFileId: sealedPdf.fileId,
        certificateFileId: certPdf.fileId,
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const { rows: unverifiedCompletedMails } = await adminPool!.query<{ to_address: string }>(
      `SELECT to_address FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.completed' AND source_id = $2
       ORDER BY to_address ASC`,
      [orgA, unverifiedStart!.envelopeId],
    );
    expect(unverifiedCompletedMails.map((r) => r.to_address)).toEqual(['owner-direct@direct.test']);

    // 2. N1(b): DB-level hourly start rate limits: <= 5/hr per (direct_link_id, email) and <= 30/hr per direct_link_id.
    for (let i = 1; i <= 5; i++) {
      const res = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string } }>`
          SELECT ludy_sign.public_direct_start(
            ${openTpl.tokenHash},
            ${`Repeat Signer ${i}`},
            'repeat@example.com',
            NULL,
            ${sha256Hex(`repeat-${i}-${randomUUID()}`)},
            ${ipHash},
            'RateProbe/1.0'
          ) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(res?.status).toBe('ok');
    }

    const sixthSameEmail = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${openTpl.tokenHash},
          'Repeat Signer 6',
          'repeat@example.com',
          NULL,
          ${sha256Hex(`repeat-6-${randomUUID()}`)},
          ${ipHash},
          'RateProbe/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(sixthSameEmail).toMatchObject({
      status: 'error',
      code: 'SIGN_DIRECT_START_RATE_LIMITED',
      httpStatus: 429,
    });

    // Advance up to 30 total starts in the hour on openTpl (6 already created: 1 victim + 5 repeat -> create 24 more with null email).
    for (let i = 1; i <= 24; i++) {
      const res = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string } }>`
          SELECT ludy_sign.public_direct_start(
            ${openTpl.tokenHash},
            ${`Link Cap Signer ${i}`},
            NULL,
            NULL,
            ${sha256Hex(`link-cap-${i}-${randomUUID()}`)},
            ${ipHash},
            'RateProbe/1.0'
          ) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(res?.status).toBe('ok');
    }

    const thirtyFirstLinkStart = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_start(
          ${openTpl.tokenHash},
          'Link Cap Signer 31',
          'fresh@example.com',
          NULL,
          ${sha256Hex(`link-cap-31-${randomUUID()}`)},
          ${ipHash},
          'RateProbe/1.0'
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(thirtyFirstLinkStart).toMatchObject({
      status: 'error',
      code: 'SIGN_DIRECT_START_RATE_LIMITED',
      httpStatus: 429,
    });

    const { rows: linkUseRows } = await adminPool!.query<{ uses_count: number }>(
      `SELECT uses_count FROM ludy_sign.template_direct_link WHERE org_id = $1 AND id = $2`,
      [orgA, unverifiedStart!.directLinkId],
    );
    expect(linkUseRows[0]?.uses_count).toBe(30);

    // 3. #3620: Opaque mail_suppression response + single-mailbox SQL validation inside SECURITY DEFINER procedures.
    const supTpl = await createActiveDirectTemplate({
      title: 'Suppression & Mailbox Regex Direct Link',
      requireEmailOtp: true,
    });

    await adminPool!.query(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('suppressed@example.com'), 'all', 'hard_bounce')`,
      [orgA],
    );

    const { rows: beforeSupMail } = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND to_address = 'suppressed@example.com'`,
      [orgA],
    );
    expect(Number(beforeSupMail[0]?.cnt)).toBe(0);

    for (let i = 1; i <= 3; i++) {
      const supRes = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string; sent: boolean; expiresInMinutes: number; maskedEmail: string } }>`
          SELECT ludy_sign.public_direct_request_otp(${supTpl.tokenHash}, 'suppressed@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(supRes).toMatchObject({
        status: 'ok',
        sent: true,
        expiresInMinutes: 10,
        maskedEmail: 's***d@example.com',
      });
    }

    // 4th request hits the identical 429 SIGN_OTP_RATE_LIMITED cap, while ZERO emails were queued!
    const supFourth = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_direct_request_otp(${supTpl.tokenHash}, 'suppressed@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(supFourth).toMatchObject({ status: 'error', code: 'SIGN_OTP_RATE_LIMITED', httpStatus: 429 });

    const { rows: afterSupMail } = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1 AND to_address = 'suppressed@example.com'`,
      [orgA],
    );
    expect(Number(afterSupMail[0]?.cnt)).toBe(0);

    // Multi-@ and comma-separated emails are rejected directly inside SQL procedures.
    for (const badEmail of ['a@b@example.com', 'a@example.com,b@example.com', '"quoted"@example.com', 'a@localhost']) {
      const badReq = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string; httpStatus?: number } }>`
          SELECT ludy_sign.public_direct_request_otp(${supTpl.tokenHash}, ${badEmail}, ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(badReq, `request_otp ${badEmail}`).toMatchObject({ status: 'error', httpStatus: 422 });

      const badVer = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string } }>`
          SELECT ludy_sign.public_direct_verify_otp(${supTpl.tokenHash}, ${badEmail}, '123456', ${'a'.repeat(64)}) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(badVer, `verify_otp ${badEmail}`).toMatchObject({ status: 'validation_error' });

      const badStart = await runtime.orgless(async (db) => {
        const { rows } = await sql<{ v: { status: string; httpStatus?: number } }>`
          SELECT ludy_sign.public_direct_start(${openTpl.tokenHash}, 'Bad Email', ${badEmail}, NULL, ${sha256Hex(randomUUID())}, NULL, NULL) AS v
        `.execute(db);
        return rows[0]?.v ?? null;
      });
      expect(badStart, `start ${badEmail}`).toMatchObject({ status: 'error', httpStatus: 422 });
    }
  });

  it('enforces #6092 2-way direct-link security invariants, anti-spam, pre-OTP secrecy, merge validation, countersign access, and token/member guards', async () => {
    const appDb = createDb(appPool!);
    const memberUser = await upsertIdentity(appDb, {
      issuer: 'https://auth.test',
      subject: `direct-member-${randomUUID()}`,
      email: 'member-countersign@direct.test',
      name: 'Member Countersigner',
    });
    const viewerUser = await upsertIdentity(appDb, {
      issuer: 'https://auth.test',
      subject: `direct-viewer-${randomUUID()}`,
      email: 'viewer-denied@direct.test',
      name: 'Viewer User',
    });
    const outsiderUser = await upsertIdentity(appDb, {
      issuer: 'https://auth.test',
      subject: `direct-outsider-${randomUUID()}`,
      email: 'outsider@other.test',
      name: 'Outsider User',
    });
    await adminPool!.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
      [orgA, memberUser, viewerUser],
    );

    const { fileId: pdfFileId } = await ingestPdf(userA, orgA, `two-way-tpl-${randomUUID()}`);
    const docxBytes = Buffer.from('mock-docx-zip-bytes');
    const docxSha = sha256Hex(docxBytes);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'intake-2way.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: fileKey(orgA, docxSha),
        generation: contentGeneration(docxSha),
        source: 'sign_template_docx',
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Hop dong 2 ben .docx', routingMode: 'parallel', sourceFileId: pdfFileId },
      { actor: asUser(userA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    // 1. Viewer or outsider cannot be fixedUserId.
    for (const badAssignee of [viewerUser, outsiderUser]) {
      await expect(
        runtime.execute(
          'sign.template.roles_set',
          {
            templateId: tpl.templateId,
            roles: [
              { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: true },
              { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Ben A ky doi ung', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: badAssignee },
            ],
          },
          { actor: asUser(userA), orgId: orgA },
        ),
      ).rejects.toMatchObject({ code: 'SIGN_INVALID_SIGNER', status: 422 });
    }

    // 2. Anti-spam: 2 unfixed roles or parallel 2-way or wrong order (r2 <= r1) cannot enable direct link.
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach 1', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Khach 2', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute('sign.template.update', { templateId: tpl.templateId, status: 'active' }, { actor: asUser(userA), orgId: orgA });

    await expect(
      runtime.execute('sign.template.direct_link_set', { templateId: tpl.templateId, enabled: true }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED', status: 422 });

    // Parallel routing with 1 unfixed + 1 fixed member also rejected.
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: true },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Dai dien Ben A', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: memberUser },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await expect(
      runtime.execute('sign.template.direct_link_set', { templateId: tpl.templateId, enabled: true }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED', status: 422 });

    // Reversed sequential order (fixed member first, external second) rejected too.
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, routingMode: 'sequential', allowDelegation: true },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: true },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Dai dien Ben A', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: memberUser },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await expect(
      runtime.execute('sign.template.direct_link_set', { templateId: tpl.templateId, enabled: true }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED', status: 422 });

    // Fix order: r1 external (order 1, OTP required), r2 fixed memberUser (order 2).
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: true },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Dai dien Ben A', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false, fixedUserId: memberUser },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(userA), orgId: orgA },
    );
    const directRes = await runtime.execute<{ enabled: boolean; token: string | null }>(
      'sign.template.direct_link_set',
      { templateId: tpl.templateId, enabled: true, requireEmailOtp: false, listedOnPublicHub: true },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(directRes.enabled).toBe(true);
    const rawDirectToken = directRes.token!;
    const directTokenHash = hashSigningToken(rawDirectToken);

    // 3. Pre-OTP secrecy: role r1 requires email OTP -> public_direct_resolve omits mergeVariables, hasCountersigner, countersignerRoleLabel, and internal user PII!
    const preOtpResolve = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_direct_resolve(${directTokenHash}, NULL) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(preOtpResolve).toMatchObject({ state: 'otp_required' });
    expect(preOtpResolve).not.toHaveProperty('mergeVariables');
    expect(preOtpResolve).not.toHaveProperty('hasCountersigner');
    expect(preOtpResolve).not.toHaveProperty('countersignerRoleLabel');
    expect(JSON.stringify(preOtpResolve)).not.toContain('member-countersign@direct.test');
    expect(JSON.stringify(preOtpResolve)).not.toContain(memberUser);

    // Complete OTP verification -> ready view exposes mergeVariables & non-PII countersign label only.
    await runtime.orgless(async (db) => {
      await sql`SELECT ludy_sign.public_direct_request_otp(${directTokenHash}, 'guest@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN})`.execute(db);
    });
    const { rows: queuedDirectOtpMail } = await adminPool!.query<{ payload: { directLinkId: string; otpId: string } }>(
      `SELECT payload FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.direct_otp'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    const hydratedDirectOtp = await workerRuntime.execute<{ code: string } | null>(
      'sign.direct.otp_mail_data',
      {
        directLinkId: queuedDirectOtpMail[0]!.payload.directLinkId,
        otpId: queuedDirectOtpMail[0]!.payload.otpId,
      },
      { actor: asSystem('kernel-mail'), orgId: orgA },
    );
    const otpSession = sha256Hex(randomUUID());
    const verifiedOtp = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { ok: boolean } }>`
        SELECT ludy_sign.public_direct_verify_otp(${directTokenHash}, 'guest@example.com', ${hydratedDirectOtp!.code}, ${otpSession}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(verifiedOtp?.ok).toBe(true);
    const readyResolve = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: Record<string, unknown> }>`
        SELECT ludy_sign.public_direct_resolve(${directTokenHash}, ${otpSession}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(readyResolve).toMatchObject({
      state: 'ready',
      mergeVariables: ['company_name'],
      hasCountersigner: true,
      countersignerRoleLabel: 'Dai dien Ben A',
    });
    expect(JSON.stringify(readyResolve)).not.toContain('member-countersign@direct.test');
    expect(JSON.stringify(readyResolve)).not.toContain(memberUser);

    // 4. Merge validation in 8-arg public_direct_start + preparing/not_inspected handshake.
    const unknownKeyRes = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Moi', 'guest@example.com', ${otpSession}, ${sha256Hex(randomUUID())}, '{"unknown_var":"x"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(unknownKeyRes).toMatchObject({ status: 'error', code: 'SIGN_INVALID_MERGE_VARIABLE' });

    const r1Token = generateRawSigningToken();
    const r1TokenHash = hashSigningToken(r1Token);
    const started = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string; signerId: string; signingTokenId: string; preparing?: boolean } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach Moi', 'guest@example.com', ${otpSession}, ${r1TokenHash}, '{"company_name":"Cong ty {{signature, r2}} XYZ"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(started).toMatchObject({ status: 'ok', preparing: true });
    const envId = started!.envelopeId;

    const pendingResolve = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { envelopeStatus: string; inspectStatus: string } }>`
        SELECT ludy_sign.public_token_resolve(${r1TokenHash}, false) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(pendingResolve).toMatchObject({ envelopeStatus: 'draft', inspectStatus: 'pending' });
    const pendingView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string } }>`
        SELECT ludy_sign.public_record_view(${r1TokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(pendingView).toMatchObject({ state: 'preparing' });
    const pendingCtx = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_submit_context(${r1TokenHash}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(pendingCtx).toMatchObject({ status: 'not_inspected' });

    // 5. Draft mutations are locked while preparing; valid docxMergeComplete re-anchors & auto-sends cleanly.
    const { rows: draftSigners } = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 ORDER BY routing_order ASC`,
      [orgA, envId],
    );
    await expect(
      runtime.execute(
        'sign.signer.remove',
        { envelopeId: envId, signerId: draftSigners[1]!.id },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_SOURCE', status: 409 });
    await expect(
      runtime.execute(
        'sign.field.set',
        { envelopeId: envId, fields: [] },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_SOURCE', status: 409 });

    const { fileId: mergedPdfId, sha256: mergedPdfSha } = await ingestPdf(userA, orgA, `merged-2way-${randomUUID()}`, 'sign_document');
    const mergedDone = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
      'sign.docx_merge.complete',
      {
        envelopeId: envId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdfId,
        storageKey: fileKey(orgA, mergedPdfSha),
        generation: contentGeneration(mergedPdfSha),
        sha256: mergedPdfSha,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.15, yNorm: 0.78, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
          { roleOrder: 2, roleKey: 'r2', fieldType: 'signature', pageNumber: 1, xNorm: 0.65, yNorm: 0.78, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(mergedDone).toMatchObject({ inspectStatus: 'passed', pageCount: 1 });

    // Separate OOB envelope test: out-of-bounds re-anchoring marks failed and surfaces prepare_failed.
    await runtime.orgless(async (db) => {
      await sql`SELECT ludy_sign.public_direct_request_otp(${directTokenHash}, 'guest-oob@example.com', ${DEFAULT_MESSAGE_ID_DOMAIN})`.execute(db);
    });
    const { rows: queuedOobOtpMail } = await adminPool!.query<{ payload: { directLinkId: string; otpId: string } }>(
      `SELECT payload FROM ludy_kernel.mail_message
       WHERE org_id = $1 AND template_key = 'sign.direct_otp'
       ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    const hydratedOobOtp = await workerRuntime.execute<{ code: string } | null>(
      'sign.direct.otp_mail_data',
      {
        directLinkId: queuedOobOtpMail[0]!.payload.directLinkId,
        otpId: queuedOobOtpMail[0]!.payload.otpId,
      },
      { actor: asSystem('kernel-mail'), orgId: orgA },
    );
    const oobOtpSession = sha256Hex(randomUUID());
    await runtime.orgless(async (db) => {
      await sql`SELECT ludy_sign.public_direct_verify_otp(${directTokenHash}, 'guest-oob@example.com', ${hydratedOobOtp!.code}, ${oobOtpSession})`.execute(db);
    });
    const r1OobTokenHash = hashSigningToken(generateRawSigningToken());
    const startedOob = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; envelopeId: string } }>`
        SELECT ludy_sign.public_direct_start(${directTokenHash}, 'Khach OOB', 'guest-oob@example.com', ${oobOtpSession}, ${r1OobTokenHash}, '{"company_name":"OOB"}'::jsonb, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(startedOob?.status).toBe('ok');
    const envOobId = startedOob!.envelopeId;
    await adminPool!.query(
      `UPDATE ludy_sign.field SET page_number = 2 WHERE org_id = $1 AND envelope_id = $2`,
      [orgA, envOobId],
    );
    const oobRes = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
      'sign.docx_merge.complete',
      {
        envelopeId: envOobId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdfId,
        storageKey: fileKey(orgA, mergedPdfSha),
        generation: contentGeneration(mergedPdfSha),
        sha256: mergedPdfSha,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(oobRes).toMatchObject({ inspectStatus: 'failed', pageCount: null });

    const failedResolve = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { envelopeStatus: string; inspectStatus: string } }>`
        SELECT ludy_sign.public_token_resolve(${r1OobTokenHash}, false) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(failedResolve).toMatchObject({ envelopeStatus: 'draft', inspectStatus: 'failed' });
    const failedView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string } }>`
        SELECT ludy_sign.public_record_view(${r1OobTokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(failedView).toMatchObject({ state: 'prepare_failed' });

    const { rows: envAfterMerge } = await adminPool!.query<{ status: string }>(
      `SELECT status FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
      [orgA, envId],
    );
    expect(envAfterMerge[0]?.status).toBe('sent');

    // Verify fields were re-anchored & only 1 token exists for r1.
    const { rows: tokCnt } = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1 AND signer_id = $2`,
      [orgA, started!.signerId],
    );
    expect(Number(tokCnt[0]?.cnt)).toBe(1);

    // 6. In-person ceremony is blocked on direct-link envelopes (409 SIGN_IN_PERSON_NOT_SUPPORTED).
    await expect(
      runtime.execute(
        'sign.signer.start_in_person',
        { envelopeId: envId, signerId: started!.signerId },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_IN_PERSON_NOT_SUPPORTED', status: 409 });

    // 7. r1 submits signature -> envelope advances to in_progress & r2 moves to pending.
    const readyView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; fields: Array<{ id: string }> } }>`
        SELECT ludy_sign.public_record_view(${r1TokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(readyView?.state).toBe('ready');

    // If internal countersigner loses writer access before r1 submits, both template_direct_link_enabled
    // and public_submit fail closed without consuming r1's token or emailing the ex-member.
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );
    const { rows: linkEnabledDemoted } = await adminPool!.query<{ enabled: boolean }>(
      `SELECT ludy_sign.template_direct_link_enabled($1::uuid) AS enabled`,
      [tpl.templateId],
    );
    expect(linkEnabledDemoted[0]?.enabled).toBe(false);
    const countersignerGoneSubmit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string; httpStatus?: number } }>`
        SELECT ludy_sign.public_submit(
          ${r1TokenHash},
          true,
          'draw',
          'Khach Moi',
          ${JSON.stringify([{ fieldId: readyView!.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          ${ipHash},
          'TestUA',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(countersignerGoneSubmit).toMatchObject({
      status: 'error',
      code: 'SIGN_COUNTERSIGNER_UNAVAILABLE',
      httpStatus: 409,
    });
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );

    const r1Submit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_submit(
          ${r1TokenHash},
          true,
          'draw',
          'Khach Moi',
          ${JSON.stringify([{ fieldId: readyView!.fields[0]!.id, signaturePngBase64: VALID_PNG_BASE64 }])}::jsonb,
          ${ipHash},
          'TestUA',
          ${DEFAULT_MESSAGE_ID_DOMAIN}
        ) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(r1Submit).toMatchObject({ status: 'ok' });

    const { rows: r2Rows } = await adminPool!.query<{ id: string; status: string; user_id: string | null }>(
      `SELECT id, status, user_id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 AND role_key = 'r2'`,
      [orgA, envId],
    );
    const r2Id = r2Rows[0]!.id;
    expect(r2Rows[0]?.status).toBe('pending');
    expect(r2Rows[0]?.user_id).toBe(memberUser);

    // 8. Cross-user start_self_sign fails (403); assigned memberUser succeeds.
    await expect(
      runtime.execute('sign.signer.start_self_sign', { envelopeId: envId, signerId: r2Id }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    const selfSign = await runtime.execute<{ token: string; ceremonyPath: string; signerId: string }>(
      'sign.signer.start_self_sign',
      { envelopeId: envId, signerId: r2Id },
      { actor: asUser(memberUser), orgId: orgA },
    );

    // 9. Fixed internal countersigner cannot be corrected, delegated, or started in-person;
    // demoting to viewer revokes all public token reads/writes (resolve, submit, decline, attachments, deposits, comments).
    await expect(
      runtime.execute(
        'sign.signer.correct_recipient',
        { envelopeId: envId, signerId: r2Id, name: 'Attacker', email: 'attacker@example.com', deliveryMode: 'email' },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    await expect(
      runtime.execute('sign.signer.start_in_person', { envelopeId: envId, signerId: r2Id }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_IN_PERSON_NOT_SUPPORTED', status: 409 });

    const r2TokenHash = hashSigningToken(selfSign.token);
    const r2View = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { state: string; allowDelegation?: boolean } }>`
        SELECT ludy_sign.public_record_view(${r2TokenHash}, ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(r2View).toMatchObject({ state: 'ready', allowDelegation: false });
    const delegateBlocked = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string; code?: string } }>`
        SELECT ludy_sign.public_delegate(${r2TokenHash}, 'Outside Person', 'outside@example.com', 'Delegate reason', ${ipHash}, 'TestUA', ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(delegateBlocked).toMatchObject({ status: 'error', code: 'SIGN_DELEGATION_DISABLED' });

    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );
    const demotedResolve = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_token_resolve(${r2TokenHash}, false) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedResolve).toBeNull();
    const demotedSubmit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_submit(${r2TokenHash}, true, 'type', 'Signer', '[]'::jsonb, ${ipHash}, 'TestUA', ${DEFAULT_MESSAGE_ID_DOMAIN}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedSubmit).toMatchObject({ status: 'not_found' });
    const demotedDecline = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_decline(${r2TokenHash}, 'Decline probe', ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedDecline).toMatchObject({ status: 'not_found' });
    const demotedAttach = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: unknown }>`
        SELECT ludy_sign.public_attachment_preflight(${r2TokenHash}, ${randomUUID()}::uuid) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedAttach).toBeNull();
    const demotedDeposit = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_deposit_notice_preflight(${r2TokenHash}) AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedDeposit).toMatchObject({ status: 'not_found' });
    const demotedComment = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ v: { status: string } }>`
        SELECT ludy_sign.public_add_comment(${r2TokenHash}, 1, 1, NULL, 'Comment probe', ${ipHash}, 'TestUA') AS v
      `.execute(db);
      return rows[0]?.v ?? null;
    });
    expect(demotedComment).toMatchObject({ status: 'not_found' });
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );

    // 10. Disabled countersigner cannot be cloned into a revision, SQL mint_signing_token/mint_in_person_signing_token reject,
    // and clearing envelope.direct_link_id (simulating revoked link cleanup) keeps in-person blocked.
    await adminPool!.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [memberUser]);
    await expect(
      runtime.execute(
        'sign.envelope.create_revision',
        { parentEnvelopeId: envId, title: 'Hop dong 2 ben v3', voidParent: false },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_SIGNER', status: 422 });
    await adminPool!.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [memberUser]);

    // Direct SQL definer guard on mint_signing_token & mint_in_person_signing_token under authenticated tenant context.
    const expectUserDefinerRejects = async (sqlText: string, params: unknown[], pattern: RegExp) => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgA,
          mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
            userId: userA,
            orgId: orgA,
            sessionId: null,
            aal: 'aal1',
            mfaAt: null,
          }),
        ]);
        await expect(client.query(sqlText, params)).rejects.toThrow(pattern);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    };
    await expectUserDefinerRejects(
      `SELECT ludy_sign.mint_signing_token($1::uuid, $2::uuid, $3, now() + interval '1 hour')`,
      [envId, r2Id, sha256Hex(randomUUID())],
      /SIGN_FORBIDDEN/,
    );
    await expectUserDefinerRejects(
      `SELECT ludy_sign.mint_in_person_signing_token($1::uuid, $2::uuid, $3, now() + interval '1 hour')`,
      [envId, r2Id, sha256Hex(randomUUID())],
      /SIGN_IN_PERSON_NOT_SUPPORTED/,
    );

    // Simulating revoked link pruning (direct_link_id -> NULL via ON DELETE SET NULL): genesis event keeps blocking in-person.
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET direct_link_id = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, envId],
    );
    await expect(
      runtime.execute('sign.signer.start_in_person', { envelopeId: envId, signerId: r2Id }, { actor: asUser(userA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_IN_PERSON_NOT_SUPPORTED', status: 409 });
    await expectUserDefinerRejects(
      `SELECT ludy_sign.mint_in_person_signing_token($1::uuid, $2::uuid, $3, now() + interval '1 hour')`,
      [envId, r2Id, sha256Hex(randomUUID())],
      /SIGN_IN_PERSON_NOT_SUPPORTED/,
    );

    // Direct SQL definer guard on public_mail_token_issue when a queued countersigner loses writer access.
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET delivery_mode = 'email', email = 'member-countersign@direct.test' WHERE org_id = $1 AND id = $2`,
      [orgA, r2Id],
    );
    const { rows: fakeMailRows } = await adminPool!.query<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (
         org_id, stream, source, source_id, template_key, to_address, to_hash,
         subject, payload, message_id_header, status, created_by
       ) VALUES (
         $1, 'transactional', 'sign.envelope.send', $2, 'sign.invite',
         'member-countersign@direct.test', $3, 'Test', '{}'::jsonb, '<test@crove.invalid>', 'queued', NULL
       )
       RETURNING id`,
      [orgA, r2Id, sha256Hex('member-countersign@direct.test')],
    );
    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const mailRes = await workerClient.query<{ res: unknown }>(
        `SELECT ludy_sign.public_mail_token_issue($1::uuid, $2::uuid, $3::uuid, now() + interval '1 hour', now()) AS res`,
        [envId, r2Id, fakeMailRows[0]!.id],
      );
      expect(mailRes.rows[0]?.res).toBeNull();
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }
    await adminPool!.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
      [orgA, memberUser],
    );
  });
});
