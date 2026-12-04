// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign meeting_minutes hardening follow-ups (#4641, Refs #4639):
//   1. Offboarding export (kernel.org.export.snapshot) includes completed org-visible meeting_minutes legal records
//      and their files after text_retention_date expiry or meeting deletion/purge (retained_org_visible = true),
//      while excluding erased unsigned envelopes, expired unsigned envelopes, and attendees-only records, and
//      preserving 3-arg ludy_sign.is_exportable_envelope(uuid, text, uuid) semantics.
//   2. cleanup_meeting_minutes_envelopes acquires child locks in canonical order (signing_token before field)
//      and scrubs pre-existing free-text void_reason on already-voided / expired / declined unsigned envelopes.
//   3. envelope_guard enforces OLD.retained_reader_ids IS NULL before snapshot assignment and rejects invalid
//      unsigned cleanup state/reason mutations.
//   4. Zero runtime role EXECUTE grants on ludy_meetings.cleanup_sign_minutes_on_meeting_delete() and
//      ludy_sign.cleanup_meeting_minutes_envelopes / envelope_guard, pinned search_path, and clean hardeningViolations.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { hardeningViolations, migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  DEFAULT_MESSAGE_ID_DOMAIN,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  contentGeneration,
  fileKey,
  mintContextToken,
  Runtime,
  sha256Hex,
  type BlobDeleteOptions,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import {
  generateCertificateCode,
  hashSigningToken,
  signAiCommands,
  signAiQueries,
  signCommands,
  signQueries,
  verifyEventChain,
  type SigningEventChainRow,
} from '@ludy/mod-sign';
import { sweepSignBlobs } from '../src/sign-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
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
  const rawBytes = Buffer.alloc(height * (1 + width * 4), 0);
  const idat = chunk('IDAT', deflateSync(rawBytes));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    idat,
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const VALID_PNG_BASE64 = makePngBase64();

suite('eSign meeting_minutes hardening & offboarding export follow-ups (#4641)', () => {
  const dbName = `ludy_test_sign_mtg_hardening_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let ownerId = '';
  let recorderId = '';
  let attendeeId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const ipHash = sha256Hex('203.0.113.77');

  function makeContextToken(userId: string, targetOrgId = orgId): string {
    const key = process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '';
    return mintContextToken(key, {
      userId,
      orgId: targetOrgId,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
  }

  async function ingestSignFile(
    actor: ReturnType<typeof asUser> | ReturnType<typeof asSystem>,
    tag: string,
    source: 'sign_document' | 'sign_sealed' | 'sign_certificate' = 'sign_document',
    contentType = 'application/pdf',
  ): Promise<{ fileId: string; sha256: string }> {
    const body =
      contentType === 'application/pdf'
        ? `%PDF-1.4\n% mtg-hardening-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`
        : JSON.stringify({ tag });
    const bytes = Uint8Array.from(Buffer.from(body, 'utf8'));
    const sha256 = sha256Hex(bytes);
    const r = actor.type === 'system' ? workerRuntime : runtime;
    const { fileId } = await r.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.${contentType === 'application/pdf' ? 'pdf' : 'json'}`,
        contentType,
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

  async function createSharedMeeting(opts: { visibility: 'org' | 'attendees'; tag: string }): Promise<string> {
    const { meetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      {
        title: `Bien ban ${opts.tag}`,
        language: 'vi',
        visibility: opts.visibility,
        keepVideo: false,
        liveNotes: false,
        summaryTemplate: 'general',
        consentMethod: 'told_at_start',
        ...(opts.visibility === 'attendees' ? { readerUserIds: [attendeeId] } : {}),
      },
      { actor: asUser(recorderId), orgId },
    );
    await runtime.execute(
      'meetings.summary.save',
      { meetingId, summary: `Tom tat ${opts.tag}`, decisions: [`Quyet dinh ${opts.tag}`] },
      { actor: asUser(recorderId), orgId },
    );
    await runtime.execute(
      'meetings.result.publish',
      { meetingId, confirmed: true },
      { actor: asUser(recorderId), orgId },
    );
    return meetingId;
  }

  async function createCompletedMinutesEnvelope(
    meetingId: string,
    tag: string,
    options: { withAttachment?: boolean; sourceFileId?: string } = {},
  ) {
    const sourceFileId = options.sourceFileId ?? (await ingestSignFile(asUser(recorderId), `comp-src-${tag}`)).fileId;
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Completed ${tag}`,
        subject: `Subject ${tag}`,
        sourceKind: 'meeting_minutes',
        sourceId: meetingId,
        sourceFileId,
      },
      { actor: asUser(recorderId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-pdf-inspect'), orgId },
    );
    const { signerId } = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        signerRole: 'signer',
        roleLabel: 'Nguoi ky',
        name: `Signer ${tag}`,
        email: `signer-${tag}@example.com`,
        deliveryMode: 'link',
      },
      { actor: asUser(recorderId), orgId },
    );
    const fieldsInput: Array<{
      signerId: string;
      fieldType: 'signature' | 'attachment';
      pageNumber: number;
      xNorm: number;
      yNorm: number;
      wNorm: number;
      hNorm: number;
      label?: string;
      required: boolean;
    }> = [{ signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }];
    if (options.withAttachment) {
      fieldsInput.push({
        signerId,
        fieldType: 'attachment',
        pageNumber: 1,
        xNorm: 0.4,
        yNorm: 0.7,
        wNorm: 0.25,
        hNorm: 0.08,
        label: 'Phu luc bien ban',
        required: true,
      });
    }
    const { fieldIds } = await runtime.execute<{ fieldIds: string[] }>(
      'sign.field.set',
      { envelopeId, fields: fieldsInput },
      { actor: asUser(recorderId), orgId },
    );
    const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
      'sign.envelope.send',
      { envelopeId },
      { actor: asUser(recorderId), orgId },
    );
    const tokenSha = hashSigningToken(sent.links[0]!.token);

    let attachmentFileId: string | null = null;
    const submitFields: Array<{ fieldId: string; signaturePngBase64?: string }> = [
      { fieldId: fieldIds[0]!, signaturePngBase64: VALID_PNG_BASE64 },
    ];
    if (options.withAttachment) {
      const attBytes = Uint8Array.from(
        Buffer.from(`%PDF-1.4\n% att-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
      );
      const attSha = sha256Hex(attBytes);
      const attRes = await appPool!.query<{ v: { status: string; fileId?: string } }>(
        `SELECT ludy_sign.public_record_attachment(
           $1, $2::uuid, $3, 'application/pdf', $4, $5, $6, $7, $8, 'HardeningTest/1.0'
         ) AS v`,
        [
          tokenSha,
          fieldIds[1]!,
          `att-${tag}.pdf`,
          attBytes.byteLength,
          attSha,
          fileKey(orgId, attSha),
          contentGeneration(attSha),
          ipHash,
        ],
      );
      expect(attRes.rows[0]?.v.status).toBe('ok');
      attachmentFileId = attRes.rows[0]!.v.fileId!;
      submitFields.push({ fieldId: fieldIds[1]! });
    }

    await appPool!.query(
      `SELECT ludy_sign.public_submit($1, true, 'draw', NULL, $2::jsonb, $3, 'HardeningTest/1.0', $4)`,
      [tokenSha, JSON.stringify(submitFields), ipHash, DEFAULT_MESSAGE_ID_DOMAIN],
    );
    const sealJob = await workerRuntime.query<{
      envelope: { completedAtIso: string | null };
      events: Array<{ event_hash: string }>;
    } | null>('sign.envelope.seal_job_data', { envelopeId }, { actor: asSystem('sign-pdf-seal'), orgId });
    const { fileId: sealedFileId } = await ingestSignFile(asSystem('sign-pdf-seal'), `sealed-${tag}`, 'sign_sealed');
    const { fileId: certFileId } = await ingestSignFile(
      asSystem('sign-pdf-seal'),
      `cert-${tag}`,
      'sign_certificate',
      'application/json',
    );
    await workerRuntime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId,
        outcome: 'sealed',
        certificateCode: generateCertificateCode(
          envelopeId,
          sealJob!.envelope.completedAtIso ?? new Date().toISOString(),
          sealJob!.events[sealJob!.events.length - 1]!.event_hash,
        ),
        sealedFileId,
        certificateFileId: certFileId,
      },
      { actor: asSystem('sign-pdf-seal'), orgId },
    );

    return { envelopeId, sourceFileId, sealedFileId, certFileId, attachmentFileId };
  }

  async function createUnsignedMinutesEnvelope(
    meetingId: string,
    tag: string,
    opts: { send?: boolean; sourceFileId?: string } = {},
  ) {
    const sourceFileId = opts.sourceFileId ?? (await ingestSignFile(asUser(recorderId), `uns-src-${tag}`)).fileId;
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Unsigned Confidential ${tag}`,
        subject: `Unsigned Subject ${tag}`,
        message: `Unsigned Message ${tag}`,
        sourceKind: 'meeting_minutes',
        sourceId: meetingId,
        sourceFileId,
      },
      { actor: asUser(recorderId), orgId },
    );
    if (opts.send) {
      await workerRuntime.execute(
        'sign.envelope.inspect_complete',
        {
          envelopeId,
          outcome: 'passed',
          pageCount: 1,
          pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        },
        { actor: asSystem('sign-pdf-inspect'), orgId },
      );
      const { signerId } = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId,
          signerRole: 'signer',
          roleLabel: 'Nguoi ky',
          name: `Unsigned Signer ${tag}`,
          email: `uns-${tag}@example.com`,
          deliveryMode: 'link',
        },
        { actor: asUser(recorderId), orgId },
      );
      await runtime.execute(
        'sign.field.set',
        {
          envelopeId,
          fields: [{ signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
        },
        { actor: asUser(recorderId), orgId },
      );
      await runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(recorderId), orgId });
    }
    return { envelopeId, sourceFileId };
  }

  async function collectExportTable(
    table: 'sign.envelope' | 'sign.signer' | 'sign.field' | 'sign.signing_event' | 'sign.envelope_obligation' | 'kernel.file',
  ) {
    const items: Array<Record<string, unknown>> = [];
    await workerRuntime.stream(
      'kernel.org.export.snapshot',
      { table },
      { actor: asSystem('org-export'), orgId },
      async (batch) => {
        for (const line of (batch as { lines: string[] }).lines) {
          items.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    return items;
  }

  async function isExportableSignFileAsOwner(fileId: string, source: 'sign_document' | 'sign_sealed' | 'sign_certificate' = 'sign_document') {
    const ownerClient = await appPool!.connect();
    try {
      await ownerClient.query('BEGIN');
      await ownerClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(ownerId),
      ]);
      const res = await ownerClient.query<{ ok: boolean }>(
        'SELECT ludy_sign.is_exportable_sign_file($1::uuid, $2::uuid, $3::text) AS ok',
        [orgId, fileId, source],
      );
      await ownerClient.query('ROLLBACK');
      return res.rows[0]?.ok ?? false;
    } finally {
      ownerClient.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'mtg-hard-app-pw', ludy_worker: 'mtg-hard-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'mtg-hard-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'mtg-hard-worker-pw'), max: 3 });

    const appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: meetingsCommands, queries: meetingsQueries })
      .register({ commands: signCommands, queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: meetingsCommands, queries: meetingsQueries })
      .register({ commands: [...signCommands, ...signAiCommands], queries: signQueries });

    ownerId = await upsertIdentity(appDb, { issuer: 'mtg-hard', subject: 'owner', email: 'owner@mtg-hard.test', name: 'Owner' });
    recorderId = await upsertIdentity(appDb, {
      issuer: 'mtg-hard',
      subject: 'recorder',
      email: 'recorder@mtg-hard.test',
      name: 'Recorder',
    });
    attendeeId = await upsertIdentity(appDb, {
      issuer: 'mtg-hard',
      subject: 'attendee',
      email: 'attendee@mtg-hard.test',
      name: 'Attendee',
    });

    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty Bien ban Hardening')).orgId;
    // The org setting "Ký biên bản họp" is off by default (#4703); these cases make minutes envelopes, so the org turns it on.
    await adminPool.query('UPDATE ludy_kernel.tenant SET meeting_minutes_esign = true WHERE org_id = $1::uuid', [orgId]);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
       ($1::uuid, $2::uuid, 'member'),
       ($1::uuid, $3::uuid, 'member')`,
      [orgId, recorderId, attendeeId],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('refuses to create a minutes envelope while the org setting "Ký biên bản họp" is off, and turning it off leaves the envelopes already made as they are (#4703)', async () => {
    const setSetting = (on: boolean) => adminPool!.query('UPDATE ludy_kernel.tenant SET meeting_minutes_esign = $2 WHERE org_id = $1::uuid', [orgId, on]);
    const meetingId = await createSharedMeeting({ visibility: 'org', tag: 'esign-setting' });
    // A file belongs to one envelope, so each call brings its own.
    const create = async (title: string, kind: 'meeting_minutes' | 'standalone' = 'meeting_minutes') => {
      const { fileId: sourceFileId } = await ingestSignFile(asUser(recorderId), `esign-setting-${randomUUID()}`);
      return runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        { title, sourceFileId, ...(kind === 'meeting_minutes' ? { sourceKind: kind, sourceId: meetingId } : {}) },
        { actor: asUser(recorderId), orgId },
      );
    };

    // Off (the default of an org that never turned it on): refused with its own code, even for the recorder of a shared meeting.
    await setSetting(false);
    await expect(create('Refused while off')).rejects.toMatchObject({ code: 'SIGN_MINUTES_SIGNING_OFF', status: 409 });
    // A standalone envelope is not affected by the setting.
    const standalone = await create('Standalone while off', 'standalone');
    expect(standalone.envelopeId).toMatch(/^[0-9a-f-]{36}$/);

    // On: the same call goes through.
    await setSetting(true);
    const made = await create('Made while on');

    // Off again: no new envelope, and the one already made is still read by its recorder.
    await setSetting(false);
    await expect(create('Refused again')).rejects.toMatchObject({ code: 'SIGN_MINUTES_SIGNING_OFF', status: 409 });
    const read = await runtime.query<{ envelope: { id: string } }>('sign.envelope.get', { envelopeId: made.envelopeId }, { actor: asUser(recorderId), orgId });
    expect(JSON.stringify(read)).toContain(made.envelopeId);
    await setSetting(true);
  });

  it('pins search_path, passes hardeningViolations, enforces zero runtime EXECUTE on cleanup triggers/definers, and locks signing_token before field', async () => {
    const adminClient = await adminPool!.connect();
    try {
      expect(await hardeningViolations(adminClient)).toEqual([]);
    } finally {
      adminClient.release();
    }

    const fnSpecs = [
      { sig: 'ludy_meetings.cleanup_sign_minutes_on_meeting_delete()', definer: true, tenantCallable: false },
      { sig: 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])', definer: true, tenantCallable: false },
      { sig: 'ludy_sign.envelope_guard()', definer: false, tenantCallable: false },
      { sig: 'ludy_sign.is_exportable_envelope(uuid,text,uuid)', definer: true, tenantCallable: true },
      { sig: 'ludy_sign.is_exportable_envelope_id(uuid,uuid)', definer: true, tenantCallable: true },
      { sig: 'ludy_sign.is_exportable_sign_file(uuid,uuid,text)', definer: true, tenantCallable: true },
    ] as const;

    const { rows: fnRows } = await adminPool!.query<{
      fn: string;
      definer: boolean;
      config: string[] | null;
      public_exec: boolean;
    }>(
      `SELECT p.oid::regprocedure::text AS fn,
              p.prosecdef AS definer,
              p.proconfig AS config,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_catalog.pg_proc p
        WHERE p.oid IN (${fnSpecs.map((f) => `'${f.sig}'::regprocedure`).join(', ')})
        ORDER BY 1`,
    );

    expect(fnRows).toHaveLength(fnSpecs.length);
    for (const spec of fnSpecs) {
      const row = fnRows.find((r) => r.fn === spec.sig);
      expect(row, spec.sig).toBeDefined();
      expect(row!.definer, `${spec.sig} prosecdef`).toBe(spec.definer);
      expect(row!.config, `${spec.sig} search_path`).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(row!.public_exec, `${spec.sig} PUBLIC EXECUTE`).toBe(false);
    }

    const candidateRoles = [
      'ludy_app',
      'ludy_worker',
      'ludy_tenant',
      'ludy_definer_tenant',
      'ludy_auth_reader',
      'crove_app',
      'crove_worker',
      'crove_tenant',
      'crove_definer_tenant',
      'crove_auth_reader',
    ];
    const { rows: presentRoleRows } = await adminPool!.query<{ rolname: string }>(
      `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
      [candidateRoles],
    );
    const activeRoles = presentRoleRows.map((r) => r.rolname);
    expect(activeRoles).toEqual(
      expect.arrayContaining(['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']),
    );

    const tenantAllowed = new Set(['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']);
    for (const spec of fnSpecs) {
      const { rows: privRows } = await adminPool!.query<{ rolname: string; can_exec: boolean }>(
        `SELECT r.rolname,
                pg_catalog.has_function_privilege(r.rolname, $1::regprocedure, 'EXECUTE') AS can_exec
           FROM pg_catalog.pg_roles r
          WHERE r.rolname = ANY($2::text[])
          ORDER BY r.rolname`,
        [spec.sig, activeRoles],
      );
      expect(privRows).toHaveLength(activeRoles.length);
      for (const priv of privRows) {
        const expected = spec.tenantCallable && tenantAllowed.has(priv.rolname);
        expect(priv.can_exec, `${priv.rolname} EXECUTE on ${spec.sig}`).toBe(expected);
      }
    }

    const { rows: defRows } = await adminPool!.query<{ def: string }>(
      `SELECT pg_catalog.pg_get_functiondef('ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::regprocedure) AS def`,
    );
    const cleanupDef = defRows[0]!.def;
    const signerLockMatch = /\bFROM\s+(?:ludy|crove)_sign\.signer\s+\w+\b[^;]*\bFOR\s+UPDATE\b/i.exec(cleanupDef);
    const tokenLockMatch = /\bFROM\s+(?:ludy|crove)_sign\.signing_token\s+\w+\b[^;]*\bFOR\s+UPDATE\b/i.exec(cleanupDef);
    const fieldLockMatch = /\bFROM\s+(?:ludy|crove)_sign\.field\s+\w+\b[^;]*\bFOR\s+UPDATE\b/i.exec(cleanupDef);
    expect(signerLockMatch, 'signer lock statement with FOR UPDATE').not.toBeNull();
    expect(tokenLockMatch, 'signing_token lock statement with FOR UPDATE').not.toBeNull();
    expect(fieldLockMatch, 'field lock statement with FOR UPDATE').not.toBeNull();
    const signerLockIdx = signerLockMatch!.index;
    const tokenLockIdx = tokenLockMatch!.index;
    const fieldLockIdx = fieldLockMatch!.index;
    expect(signerLockIdx).toBeGreaterThan(-1);
    expect(tokenLockIdx).toBeGreaterThan(signerLockIdx);
    expect(fieldLockIdx).toBeGreaterThan(tokenLockIdx);
  });

  it('exports completed org-visible meeting_minutes envelopes and files after deletion/purge or retention expiry while keeping unsigned/attendees excluded', async () => {
    // 1. Deleted org-visible meeting (meetings.meeting.delete): completed + attachment exported; unsigned excluded.
    const mtgOrgDel = await createSharedMeeting({ visibility: 'org', tag: 'org-del' });
    const orgDelComp = await createCompletedMinutesEnvelope(mtgOrgDel, 'org-del', { withAttachment: true });
    const orgDelUns = await createUnsignedMinutesEnvelope(mtgOrgDel, 'org-del', { send: true });
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgOrgDel }, { actor: asUser(recorderId), orgId });

    // 2. Org-visible meeting with expired text_retention_date (still in table before text_purge): completed exported; unsigned excluded.
    const mtgOrgExp = await createSharedMeeting({ visibility: 'org', tag: 'org-exp' });
    const orgExpComp = await createCompletedMinutesEnvelope(mtgOrgExp, 'org-exp');
    const orgExpUns = await createUnsignedMinutesEnvelope(mtgOrgExp, 'org-exp', { send: false });
    await adminPool!.query(
      `UPDATE ludy_meetings.meeting
          SET text_retention_date = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1)
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, mtgOrgExp],
    );

    // 3. Org-visible meeting purged via meetings.retention.shred (kind = 'text'): completed + files exported; unsigned excluded.
    const mtgOrgPurge = await createSharedMeeting({ visibility: 'org', tag: 'org-purge' });
    const orgPurgeComp = await createCompletedMinutesEnvelope(mtgOrgPurge, 'org-purge');
    const orgPurgeUns = await createUnsignedMinutesEnvelope(mtgOrgPurge, 'org-purge', { send: true });
    await adminPool!.query(
      `UPDATE ludy_meetings.meeting
          SET text_retention_date = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1)
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, mtgOrgPurge],
    );
    const shredRes = await workerRuntime.execute<{ applied: boolean }>(
      'meetings.retention.shred',
      { meetingId: mtgOrgPurge, kind: 'text' },
      { actor: asSystem('meetings.retention'), orgId },
    );
    expect(shredRes.applied).toBe(true);

    // 4. Deleted attendees-only meeting (owner_delete): BOTH completed (retained_org_visible = false) and unsigned excluded.
    const mtgAttDel = await createSharedMeeting({ visibility: 'attendees', tag: 'att-del' });
    const attDelComp = await createCompletedMinutesEnvelope(mtgAttDel, 'att-del', { withAttachment: true });
    const attDelUns = await createUnsignedMinutesEnvelope(mtgAttDel, 'att-del', { send: true });
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: mtgAttDel }, { actor: asMfa(ownerId), orgId });

    // 5. Live unexpired org-visible meeting: unsigned envelope still exportable while live.
    const mtgOrgLive = await createSharedMeeting({ visibility: 'org', tag: 'org-live' });
    const orgLiveUns = await createUnsignedMinutesEnvelope(mtgOrgLive, 'org-live', { send: false });

    // Seed obligation rows across deleted org completed, deleted org unsigned, and deleted attendees completed.
    await adminPool!.query(
      `INSERT INTO ludy_sign.envelope_obligation (org_id, envelope_id, status, created_by) VALUES
       ($1::uuid, $2::uuid, 'confirmed', $5::uuid),
       ($1::uuid, $3::uuid, 'confirmed', $5::uuid),
       ($1::uuid, $4::uuid, 'confirmed', $5::uuid)`,
      [orgId, orgDelComp.envelopeId, orgDelUns.envelopeId, attDelComp.envelopeId, ownerId],
    );

    // 3-arg legacy helper stays fail-closed on deleted meetings for Invariant suite compatibility, while status-aware 2-arg helper exports retained org records.
    const ownerClient = await appPool!.connect();
    try {
      await ownerClient.query('BEGIN');
      await ownerClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(ownerId),
      ]);
      const compatCheck = await ownerClient.query<{ legacy_del: boolean; status_del: boolean; status_att: boolean }>(
        `SELECT ludy_sign.is_exportable_envelope($1::uuid, 'meeting_minutes', $2::uuid) AS legacy_del,
                ludy_sign.is_exportable_envelope_id($1::uuid, $3::uuid) AS status_del,
                ludy_sign.is_exportable_envelope_id($1::uuid, $4::uuid) AS status_att`,
        [orgId, mtgOrgDel, orgDelComp.envelopeId, attDelComp.envelopeId],
      );
      expect(compatCheck.rows[0]).toEqual({ legacy_del: false, status_del: true, status_att: false });
      await ownerClient.query('ROLLBACK');
    } finally {
      ownerClient.release();
    }

    // Non-owner members must always get false from is_exportable_envelope_id and is_exportable_sign_file.
    const memberClient = await appPool!.connect();
    try {
      await memberClient.query('BEGIN');
      await memberClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(recorderId),
      ]);
      const nonOwnerRes = await memberClient.query<{ env_ok: boolean; file_ok: boolean }>(
        `SELECT ludy_sign.is_exportable_envelope_id($1::uuid, $2::uuid) AS env_ok,
                ludy_sign.is_exportable_sign_file($1::uuid, $3::uuid, 'sign_sealed') AS file_ok`,
        [orgId, orgDelComp.envelopeId, orgDelComp.sealedFileId],
      );
      expect(nonOwnerRes.rows[0]).toEqual({ env_ok: false, file_ok: false });
      await memberClient.query('ROLLBACK');
    } finally {
      memberClient.release();
    }

    const collectTable = collectExportTable;

    const exportedEnvIds = (await collectTable('sign.envelope')).map((r) => r.id as string);
    expect(exportedEnvIds).toEqual(
      expect.arrayContaining([
        orgDelComp.envelopeId,
        orgExpComp.envelopeId,
        orgPurgeComp.envelopeId,
        orgLiveUns.envelopeId,
      ]),
    );
    expect(exportedEnvIds).not.toContain(orgDelUns.envelopeId);
    expect(exportedEnvIds).not.toContain(orgExpUns.envelopeId);
    expect(exportedEnvIds).not.toContain(orgPurgeUns.envelopeId);
    expect(exportedEnvIds).not.toContain(attDelComp.envelopeId);
    expect(exportedEnvIds).not.toContain(attDelUns.envelopeId);

    for (const table of ['sign.signer', 'sign.field', 'sign.signing_event'] as const) {
      const childEnvIds = (await collectTable(table)).map((r) => r.envelope_id as string);
      expect(childEnvIds, `${table} includes completed`).toEqual(
        expect.arrayContaining([orgDelComp.envelopeId, orgExpComp.envelopeId, orgPurgeComp.envelopeId]),
      );
      expect(childEnvIds, `${table} excludes attendees-only & erased`).not.toContain(attDelComp.envelopeId);
      expect(childEnvIds, `${table} excludes deleted unsigned`).not.toContain(orgDelUns.envelopeId);
      expect(childEnvIds, `${table} excludes expired unsigned`).not.toContain(orgExpUns.envelopeId);
    }

    const exportedOblEnvIds = (await collectTable('sign.envelope_obligation')).map((r) => r.envelope_id as string);
    expect(exportedOblEnvIds).toContain(orgDelComp.envelopeId);
    expect(exportedOblEnvIds).not.toContain(orgDelUns.envelopeId);
    expect(exportedOblEnvIds).not.toContain(attDelComp.envelopeId);

    const exportedFileIds = (await collectTable('kernel.file')).map((r) => r.id as string);
    expect(exportedFileIds).toEqual(
      expect.arrayContaining([
        orgDelComp.sourceFileId,
        orgDelComp.sealedFileId,
        orgDelComp.certFileId,
        orgDelComp.attachmentFileId!,
        orgExpComp.sourceFileId,
        orgExpComp.sealedFileId,
        orgExpComp.certFileId,
        orgPurgeComp.sourceFileId,
        orgPurgeComp.sealedFileId,
        orgPurgeComp.certFileId,
        orgLiveUns.sourceFileId,
      ]),
    );
    expect(exportedFileIds).not.toContain(orgDelUns.sourceFileId);
    expect(exportedFileIds).not.toContain(orgExpUns.sourceFileId);
    expect(exportedFileIds).not.toContain(orgPurgeUns.sourceFileId);
    expect(exportedFileIds).not.toContain(attDelComp.sourceFileId);
    expect(exportedFileIds).not.toContain(attDelComp.sealedFileId);
    expect(exportedFileIds).not.toContain(attDelComp.certFileId);
    expect(exportedFileIds).not.toContain(attDelComp.attachmentFileId!);
    expect(exportedFileIds).not.toContain(attDelUns.sourceFileId);
  });

  it('scrubs pre-existing void_reason on already-voided unsigned envelopes and enforces tightened envelope_guard checks', async () => {
    const mtgId = await createSharedMeeting({ visibility: 'org', tag: 'void-scrub' });
    const envAlreadyVoided = await createUnsignedMinutesEnvelope(mtgId, 'already-voided', { send: true });
    const envDraft = await createUnsignedMinutesEnvelope(mtgId, 'draft-scrub', { send: false });
    const compEnv = await createCompletedMinutesEnvelope(mtgId, 'comp-guard');

    const sensitiveReason = 'Canceled after CEO Nguyen Van A raised confidential pricing dispute';
    await runtime.execute(
      'sign.envelope.void',
      { envelopeId: envAlreadyVoided.envelopeId, reason: sensitiveReason },
      { actor: asUser(recorderId), orgId },
    );

    await runtime.execute('meetings.meeting.delete', { meetingId: mtgId }, { actor: asUser(recorderId), orgId });

    const { rows: scrubRows } = await adminPool!.query<{
      id: string;
      status: string;
      void_reason: string | null;
      title: string;
      subject: string | null;
      message: string | null;
      shared_summary_json: unknown;
    }>(
      `SELECT id, status, void_reason, title, subject, message, shared_summary_json
         FROM ludy_sign.envelope
        WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
      [orgId, [envAlreadyVoided.envelopeId, envDraft.envelopeId]],
    );

    const alreadyVoidedRow = scrubRows.find((r) => r.id === envAlreadyVoided.envelopeId)!;
    expect(alreadyVoidedRow).toEqual({
      id: envAlreadyVoided.envelopeId,
      status: 'voided',
      void_reason: null,
      title: '[Erased meeting minutes]',
      subject: null,
      message: null,
      shared_summary_json: null,
    });

    const draftRow = scrubRows.find((r) => r.id === envDraft.envelopeId)!;
    expect(draftRow).toEqual({
      id: envDraft.envelopeId,
      status: 'voided',
      void_reason: 'meeting_deleted',
      title: '[Erased meeting minutes]',
      subject: null,
      message: null,
      shared_summary_json: null,
    });

    for (const id of [envAlreadyVoided.envelopeId, envDraft.envelopeId]) {
      const { rows: events } = await adminPool!.query<SigningEventChainRow>(
        'SELECT * FROM ludy_sign.signing_event WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY seq ASC',
        [orgId, id],
      );
      expect(verifyEventChain(events), `event chain valid for ${id}`).toMatchObject({ valid: true });
    }

    // Tenant user cannot touch retained_* metadata directly.
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(ownerId),
      ]);
      await expect(
        appClient.query(
          `UPDATE ludy_sign.envelope SET retained_org_visible = false WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, compEnv.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    const mtgExpired = await createSharedMeeting({ visibility: 'attendees', tag: 'expired-guard' });
    const envExp = await createUnsignedMinutesEnvelope(mtgExpired, 'expired-guard', { send: true });
    const envPreVoided = await createUnsignedMinutesEnvelope(mtgExpired, 'prevoided-guard', { send: true });
    await runtime.execute(
      'sign.envelope.void',
      { envelopeId: envPreVoided.envelopeId, reason: 'Pre-existing secret reason' },
      { actor: asUser(recorderId), orgId },
    );

    // Even when executed as the cleanup owner with the cleanup GUC set, envelope_guard blocks:
    //   a) overwriting an already-populated retained_reader_ids snapshot (OLD.retained_reader_ids IS NULL guard),
    //   b) leaving a pre-existing void_reason un-scrubbed on an already-voided envelope during cleanup,
    //   c) forcing an expired envelope's status to 'voided' during cleanup.
    const adminClient = await adminPool!.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(ownerId),
      ]);
      await adminClient.query(`SELECT pg_catalog.set_config('ludy.sign_meeting_cleanup', $1::text, true)`, [orgId]);

      await adminClient.query('SAVEPOINT sp_snapshot_overwrite');
      await expect(
        adminClient.query(
          `UPDATE ludy_sign.envelope
              SET retained_reader_ids = ARRAY[]::uuid[]
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, compEnv.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await adminClient.query('ROLLBACK TO SAVEPOINT sp_snapshot_overwrite');

      await adminClient.query('SAVEPOINT sp_void_reason_preserve');
      await expect(
        adminClient.query(
          `UPDATE ludy_sign.envelope
              SET title = '[Erased meeting minutes]',
                  subject = NULL,
                  message = NULL,
                  inspect_error = NULL,
                  detected_tags_json = NULL,
                  share_summary_with_signers = false,
                  shared_summary_json = NULL,
                  version = version + 1
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, envPreVoided.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await adminClient.query('ROLLBACK TO SAVEPOINT sp_void_reason_preserve');

      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query(
        `UPDATE ludy_sign.envelope SET status = 'expired', expired_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, envExp.envelopeId],
      );
      await adminClient.query('SET LOCAL session_replication_role = origin');

      await adminClient.query('SAVEPOINT sp_expired_status_flip');
      await expect(
        adminClient.query(
          `UPDATE ludy_sign.envelope
              SET status = 'voided',
                  voided_at = now(),
                  void_reason = 'meeting_deleted',
                  title = '[Erased meeting minutes]',
                  subject = NULL,
                  message = NULL,
                  inspect_error = NULL,
                  detected_tags_json = NULL,
                  share_summary_with_signers = false,
                  shared_summary_json = NULL,
                  version = version + 1
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, envExp.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await adminClient.query('ROLLBACK TO SAVEPOINT sp_expired_status_flip');

      await adminClient.query('ROLLBACK');
    } finally {
      adminClient.release();
    }
  });

  it('exports shared source_file_id only when an exportable completed envelope shares the same source (#4692)', async () => {
    // 1. Same-meeting coexistence (org-visible deleted meeting): completed + erased unsigned share one source_file_id -> exported.
    const mtgOrgShared = await createSharedMeeting({ visibility: 'org', tag: 'shared-org' });
    const sharedOrgSrc = await ingestSignFile(asUser(recorderId), 'shared-org-src');
    const orgSharedComp = await createCompletedMinutesEnvelope(mtgOrgShared, 'shared-org-comp', {
      sourceFileId: sharedOrgSrc.fileId,
    });
    const orgSharedUns = await createUnsignedMinutesEnvelope(mtgOrgShared, 'shared-org-uns', {
      send: true,
      sourceFileId: sharedOrgSrc.fileId,
    });
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgOrgShared }, { actor: asUser(recorderId), orgId });

    // 2. Same-meeting attendees-only exclusion: completed (retained_org_visible = false) + erased unsigned share one source_file_id -> excluded.
    const mtgAttShared = await createSharedMeeting({ visibility: 'attendees', tag: 'shared-att' });
    const sharedAttSrc = await ingestSignFile(asUser(recorderId), 'shared-att-src');
    const attSharedComp = await createCompletedMinutesEnvelope(mtgAttShared, 'shared-att-comp', {
      sourceFileId: sharedAttSrc.fileId,
    });
    const attSharedUns = await createUnsignedMinutesEnvelope(mtgAttShared, 'shared-att-uns', {
      send: true,
      sourceFileId: sharedAttSrc.fileId,
    });
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: mtgAttShared }, { actor: asMfa(ownerId), orgId });

    // 3. Cross-source exclusion: meeting A's erased unsigned row sharing meeting B's completed source_file_id stays denied.
    const mtgCrossA = await createSharedMeeting({ visibility: 'org', tag: 'cross-a' });
    const mtgCrossB = await createSharedMeeting({ visibility: 'org', tag: 'cross-b' });
    const crossSrc = await ingestSignFile(asUser(recorderId), 'shared-cross-src');
    const crossBComp = await createCompletedMinutesEnvelope(mtgCrossB, 'cross-b-comp', {
      sourceFileId: crossSrc.fileId,
    });

    await expect(
      runtime.execute(
        'sign.envelope.create',
        {
          title: 'Cross-source reuse denied',
          sourceKind: 'meeting_minutes',
          sourceId: mtgCrossA,
          sourceFileId: crossSrc.fileId,
        },
        { actor: asUser(recorderId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    const crossAUns = await createUnsignedMinutesEnvelope(mtgCrossA, 'cross-a-uns', { send: true });
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgCrossA }, { actor: asUser(recorderId), orgId });
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgCrossB }, { actor: asUser(recorderId), orgId });

    expect(await isExportableSignFileAsOwner(crossSrc.fileId)).toBe(true);

    // Simulate a legacy cross-source source_file_id reference on erased meeting A without touching meeting B.
    const crossSrcMeta = (
      await adminPool!.query<{ storage_key: string; generation: string }>(
        'SELECT storage_key, generation FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid',
        [orgId, crossSrc.fileId],
      )
    ).rows[0]!;
    await adminPool!.query(
      `UPDATE ludy_sign.envelope
          SET source_file_id = $3::uuid,
              source_storage_key = $4::text,
              source_generation = $5::text
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, crossAUns.envelopeId, crossSrc.fileId, crossSrcMeta.storage_key, crossSrcMeta.generation],
    );

    expect(await isExportableSignFileAsOwner(sharedOrgSrc.fileId)).toBe(true);
    expect(await isExportableSignFileAsOwner(sharedAttSrc.fileId)).toBe(false);
    expect(await isExportableSignFileAsOwner(crossSrc.fileId)).toBe(false);
    expect(await isExportableSignFileAsOwner(crossBComp.sealedFileId, 'sign_sealed')).toBe(true);

    const exportedEnvIds = (await collectExportTable('sign.envelope')).map((r) => r.id as string);
    expect(exportedEnvIds).toEqual(expect.arrayContaining([orgSharedComp.envelopeId, crossBComp.envelopeId]));
    expect(exportedEnvIds).not.toContain(orgSharedUns.envelopeId);
    expect(exportedEnvIds).not.toContain(attSharedComp.envelopeId);
    expect(exportedEnvIds).not.toContain(attSharedUns.envelopeId);
    expect(exportedEnvIds).not.toContain(crossAUns.envelopeId);

    const exportedFileIds = (await collectExportTable('kernel.file')).map((r) => r.id as string);
    expect(exportedFileIds).toEqual(
      expect.arrayContaining([
        sharedOrgSrc.fileId,
        orgSharedComp.sealedFileId,
        orgSharedComp.certFileId,
        crossBComp.sealedFileId,
        crossBComp.certFileId,
      ]),
    );
    expect(exportedFileIds).not.toContain(sharedAttSrc.fileId);
    expect(exportedFileIds).not.toContain(attSharedComp.sealedFileId);
    expect(exportedFileIds).not.toContain(attSharedComp.certFileId);
    expect(exportedFileIds).not.toContain(crossSrc.fileId);
  });

  it('rejects completed meeting_minutes envelopes as follow-up parents in sign.envelope.create_followup and ludy_sign.envelope_guard() (#5662)', async () => {
    const meetingId = await createSharedMeeting({ visibility: 'org', tag: 'followup-reject' });
    const mmEnv = await createCompletedMinutesEnvelope(meetingId, 'followup-reject');
    const childSrc = await ingestSignFile(asUser(recorderId), 'mm-followup-child');

    await expect(
      runtime.execute(
        'sign.envelope.create_followup',
        {
          parentEnvelopeId: mmEnv.envelopeId,
          relationshipKind: 'addendum',
          title: 'Invalid Minutes Followup',
          sourceFileId: childSrc.fileId,
        },
        { actor: asUser(recorderId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_PARENT', status: 422 });

    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(recorderId),
      ]);
      await client.query('SAVEPOINT sp_mm_followup');
      await expect(
        client.query(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, parent_envelope_id, relationship_kind,
             source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, created_by
           ) VALUES ($1::uuid, 'Guard Minutes Reject', 'draft', 'parallel', 'standalone', $2::uuid, 'addendum', $3::uuid, $4, $5, $6, 'pending', $7::uuid)`,
          [
            orgId,
            mmEnv.envelopeId,
            childSrc.fileId,
            fileKey(orgId, childSrc.sha256),
            contentGeneration(childSrc.sha256),
            childSrc.sha256,
            recorderId,
          ],
        ),
      ).rejects.toThrow(/SIGN_INVALID_PARENT/);
      await client.query('ROLLBACK TO SAVEPOINT sp_mm_followup');
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });
  it('refuses the files of a minutes envelope erased with its meeting: unreadable by any member, not reusable for a new envelope, and no AI analysis saved for it; a completed envelope stays readable (#6129)', async () => {
    const canReadAs = async (userId: string, fileId: string): Promise<boolean> => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, makeContextToken(userId)]);
        const res = await client.query<{ ok: boolean }>('SELECT ludy_sign.can_read_sign_file($1::uuid) AS ok', [fileId]);
        await client.query('ROLLBACK');
        return res.rows[0]?.ok ?? false;
      } finally {
        client.release();
      }
    };
    const meetingId = await createSharedMeeting({ visibility: 'org', tag: 'erased-files' });
    const unsigned = await createUnsignedMinutesEnvelope(meetingId, 'erased-files', { send: true });
    const completed = await createCompletedMinutesEnvelope(meetingId, 'erased-files-completed');
    // Before the erasure the recorder, who uploaded the file, and the owner both read the unsigned envelope's source file.
    expect(await canReadAs(recorderId, unsigned.sourceFileId)).toBe(true);
    expect(await canReadAs(ownerId, completed.sourceFileId)).toBe(true);

    await runtime.execute('meetings.meeting.delete', { meetingId }, { actor: asUser(recorderId), orgId });
    const erased = await adminPool!.query<{ title: string; status: string }>('SELECT title, status FROM ludy_sign.envelope WHERE org_id = $1::uuid AND id = $2::uuid', [orgId, unsigned.envelopeId]);
    expect(erased.rows[0]).toMatchObject({ title: '[Erased meeting minutes]', status: 'voided' });

    // The erased envelope's file: no member reads it, the uploader included; the signed (completed) envelope of the same meeting is unchanged.
    expect(await canReadAs(recorderId, unsigned.sourceFileId)).toBe(false);
    expect(await canReadAs(ownerId, unsigned.sourceFileId)).toBe(false);
    expect(await canReadAs(ownerId, completed.sourceFileId)).toBe(true);
    // It cannot be taken for a new envelope either.
    await expect(
      runtime.execute('sign.envelope.create', { title: 'Reuse of an erased file', sourceFileId: unsigned.sourceFileId }, { actor: asUser(recorderId), orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_FILE_NOT_FOUND', status: 404 });

    // A job that was already running cannot save an analysis for the erased envelope, nor for one that is only voided.
    const analysis = (envelopeId: string) =>
      workerRuntime.execute('sign.ai_analysis.record', { envelopeId, sourceSha256: 'a'.repeat(64), status: 'failed', errorMessage: 'late result' }, { actor: asSystem('sign-ai-analysis'), orgId });
    await expect(analysis(unsigned.envelopeId)).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });
    const standalone = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Standalone to void', sourceFileId: (await ingestSignFile(asUser(recorderId), `voided-${randomUUID()}`)).fileId },
      { actor: asUser(recorderId), orgId },
    );
    await runtime.execute('sign.envelope.void', { envelopeId: standalone.envelopeId, reason: 'no longer needed' }, { actor: asUser(recorderId), orgId });
    await expect(analysis(standalone.envelopeId)).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_ACTIVE', status: 409 });
  });

  it('keeps the erased marker to real erasures, refuses the erased and voided envelope in the AI and playbook reads, and refuses an erased file for a template or a draft document (#6129)', async () => {
    const canReadAs = async (userId: string, fileId: string): Promise<boolean> => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, makeContextToken(userId)]);
        const res = await client.query<{ ok: boolean }>('SELECT ludy_sign.can_read_sign_file($1::uuid) AS ok', [fileId]);
        await client.query('ROLLBACK');
        return res.rows[0]?.ok ?? false;
      } finally {
        client.release();
      }
    };
    const as = { actor: asUser(recorderId), orgId };

    // The reserved title cannot be set by hand: not on create, not on update.
    const reservedFile = (await ingestSignFile(asUser(recorderId), `reserved-${randomUUID()}`)).fileId;
    await expect(runtime.execute('sign.envelope.create', { title: '[Erased meeting minutes]', sourceFileId: reservedFile }, as)).rejects.toThrow();
    const draft = await runtime.execute<{ envelopeId: string }>('sign.envelope.create', { title: 'A draft', sourceFileId: reservedFile }, as);
    await expect(runtime.execute('sign.envelope.update', { envelopeId: draft.envelopeId, expectedVersion: 1, title: '[Erased meeting minutes]' }, as)).rejects.toThrow();

    // An erased envelope, then the file refused for a template and for a draft's extra document.
    const meetingId = await createSharedMeeting({ visibility: 'org', tag: 'erased-reuse' });
    const minutes = await createUnsignedMinutesEnvelope(meetingId, 'erased-reuse', { send: true });

    // A live draft minutes envelope that only carries the reserved title (set around the commands) is not an erased envelope: its file stays readable and the AI read still answers.
    const spoofMeetingId = await createSharedMeeting({ visibility: 'org', tag: 'erased-spoof' });
    const spoof = await createUnsignedMinutesEnvelope(spoofMeetingId, 'erased-spoof');
    await adminPool!.query("UPDATE ludy_sign.envelope SET title = '[Erased meeting minutes]' WHERE org_id = $1::uuid AND id = $2::uuid", [orgId, spoof.envelopeId]);
    expect(await canReadAs(recorderId, spoof.sourceFileId)).toBe(true);

    await runtime.execute('meetings.meeting.delete', { meetingId }, as);

    expect(await canReadAs(recorderId, minutes.sourceFileId)).toBe(false);

    await expect(runtime.execute('sign.template.create', { title: 'Template on an erased file', sourceFileId: minutes.sourceFileId }, as)).rejects.toMatchObject({
      code: 'SIGN_FILE_NOT_FOUND',
      status: 404,
    });
    await expect(
      runtime.execute('sign.envelope.document.add', { envelopeId: draft.envelopeId, sourceFileId: minutes.sourceFileId }, as),
    ).rejects.toMatchObject({ code: 'SIGN_FILE_NOT_FOUND', status: 404 });

    // The AI and playbook reads: 404 for the erased envelope, 409 for a voided one.
    const sourceCalls: Array<(envelopeId: string) => Promise<unknown>> = [
      (envelopeId) => runtime.query('sign.ai_analysis.source', { envelopeId }, as),
      (envelopeId) => runtime.query('sign.playbook.source', { envelopeId }, as),
      (envelopeId) =>
        runtime.execute('sign.playbook.record_check', { envelopeId, sourceSha256: 'a'.repeat(64), mode: 'manual', promptVersion: null, extractedPages: [] }, as),
    ];
    const voided = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Standalone to void', sourceFileId: (await ingestSignFile(asUser(recorderId), `voided-read-${randomUUID()}`)).fileId },
      as,
    );
    await runtime.execute('sign.envelope.void', { envelopeId: voided.envelopeId, reason: 'no longer needed' }, as);
    for (const call of sourceCalls) {
      await expect(call(minutes.envelopeId)).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });
      await expect(call(voided.envelopeId)).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_ACTIVE', status: 409 });
    }
    // The spoofed draft is not refused as erased.
    await expect(runtime.query('sign.ai_analysis.source', { envelopeId: spoof.envelopeId }, as)).resolves.toBeTruthy();
  });
  it('voids and erases the minutes envelopes nobody signed of a meeting the erasure rewrote, keeps every one a person signed, counts both, drops the invitation mails, and leaves the envelopes of other meetings and other orgs (#6110)', async () => {
    const value = 'xoa.6110@erase.test';
    const rewritten = await createSharedMeeting({ visibility: 'org', tag: 'erase-6110-a' });
    const untouched = await createSharedMeeting({ visibility: 'org', tag: 'erase-6110-b' });
    // A published line that holds the value: the owner reads the meeting (org visible), so the erasure rewrites it.
    await adminPool!.query(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 5, 9, 'Lan', $4, 'published')`,
      [orgId, randomUUID(), rewritten, `Gửi báo giá cho ${value} trước thứ Sáu`],
    );
    const draft = await createUnsignedMinutesEnvelope(rewritten, 'erase-6110-draft');
    const inFlight = await createUnsignedMinutesEnvelope(rewritten, 'erase-6110-sent', { send: true });
    const partlySigned = await createUnsignedMinutesEnvelope(rewritten, 'erase-6110-partly', { send: true });
    const signed = await createCompletedMinutesEnvelope(rewritten, 'erase-6110-done');
    const other = await createUnsignedMinutesEnvelope(untouched, 'erase-6110-other');
    // One signer of `partlySigned` has signed: the envelope is in progress, which a person's signature makes a record (set as superuser with the guards set aside, as the signing path would).
    const setup = await adminPool!.connect();
    try {
      await setup.query(`SET session_replication_role = replica`);
      await setup.query(`UPDATE ludy_sign.signer SET status = 'signed', signed_at = now() WHERE org_id = $1 AND envelope_id = $2`, [orgId, partlySigned.envelopeId]);
      await setup.query(`UPDATE ludy_sign.envelope SET status = 'in_progress' WHERE org_id = $1 AND id = $2`, [orgId, partlySigned.envelopeId]);
      // The per-page text the Vault indexed for the envelope in flight (a frozen copy of the minutes).
      await setup.query(
        `INSERT INTO ludy_sign.envelope_page_text (org_id, envelope_id, doc_index, page_number, global_page_number, page_text) VALUES ($1, $2, 1, 1, 1, $3)`,
        [orgId, inFlight.envelopeId, `Biên bản: gửi báo giá cho ${value}`],
      );
      await setup.query(`SET session_replication_role = DEFAULT`);
    } finally {
      setup.release();
    }
    // The invitation mail of the envelope in flight (as the send path queues it: source and the signer id), and one of the signed envelope.
    const signerOf = async (envelopeId: string) =>
      (await adminPool!.query<{ id: string }>(`SELECT id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2 ORDER BY id LIMIT 1`, [orgId, envelopeId])).rows[0]!.id;
    const inFlightSigner = await signerOf(inFlight.envelopeId);
    const signedSigner = await signerOf(partlySigned.envelopeId);
    // The signers are "link" signers (no mail is queued for them), so the invitation mails are seeded as the send path stores them: the source of the command and the signer id, the title in the subject and the payload.
    for (const signerId of [inFlightSigner, signedSigner]) {
      await adminPool!.query(
        `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
         VALUES ($1, 'transactional', 'sign.envelope.send', $2, 'sign.invite', $3, $4, $5, $6::jsonb, $7, 'queued')`,
        [orgId, signerId, `ky-${signerId.slice(0, 8)}@example.com`, sha256Hex(signerId), `Mời ký: Biên bản ${value}`, JSON.stringify({ docTitle: `Biên bản ${value}` }), `<${signerId}@mtg-hard.test>`],
      );
    }
    const mailRows = (signerId: string) =>
      adminPool!.query<{ subject: string | null; payload: unknown }>(`SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2 AND source LIKE 'sign.%'`, [orgId, signerId]);
    expect((await mailRows(inFlightSigner)).rows.length).toBeGreaterThan(0);
    expect((await mailRows(inFlightSigner)).rows.some((m) => (m.subject ?? '').length > 0)).toBe(true);

    // Another org, with its own minutes envelope: the erasure of this org never reaches it.
    const orgB = (await createOrg(runtime, asUser(ownerId), 'Cong ty khac 6110')).orgId;
    await adminPool!.query('UPDATE ludy_kernel.tenant SET meeting_minutes_esign = true WHERE org_id = $1::uuid', [orgB]);
    await adminPool!.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`, [orgB, recorderId]);
    const savedOrg = orgId;
    let foreign: { envelopeId: string };
    try {
      orgId = orgB;
      const foreignMeeting = await createSharedMeeting({ visibility: 'org', tag: 'erase-6110-foreign' });
      foreign = await createUnsignedMinutesEnvelope(foreignMeeting, 'erase-6110-foreign');
    } finally {
      orgId = savedOrg;
    }

    const state = async (envelopeId: string, org: string = orgId) =>
      (
        await adminPool!.query<{ status: string; title: string; subject: string | null; message: string | null; void_reason: string | null; signers: string; pages: string; tokens: string; fields: string }>(
          `SELECT e.status, e.title, e.subject, e.message, e.void_reason,
                  (SELECT count(*) FROM ludy_sign.signer s WHERE s.org_id = e.org_id AND s.envelope_id = e.id)::text AS signers,
                  (SELECT count(*) FROM ludy_sign.envelope_page_text p WHERE p.org_id = e.org_id AND p.envelope_id = e.id)::text AS pages,
                  (SELECT count(*) FROM ludy_sign.signing_token t WHERE t.org_id = e.org_id AND t.envelope_id = e.id)::text AS tokens,
                  (SELECT count(*) FROM ludy_sign.field f WHERE f.org_id = e.org_id AND f.envelope_id = e.id)::text AS fields
             FROM ludy_sign.envelope e WHERE e.org_id = $1 AND e.id = $2`,
          [org, envelopeId],
        )
      ).rows[0]!;
    const signedBefore = await state(signed.envelopeId);
    const partlyBefore = await state(partlySigned.envelopeId);
    const foreignBefore = await state(foreign!.envelopeId, orgB);
    expect(signedBefore.status).toBe('completed');
    expect(partlyBefore).toMatchObject({ status: 'in_progress', signers: '1' });

    const out = await runtime.execute<{ erased: Array<{ column: string; rows: number }>; kept: Array<{ column: string; rows: number; reason: string }> }>(
      'kernel.personal_data.erase',
      { value },
      { actor: { ...asMfa(ownerId), sessionId: randomUUID() }, orgId, idempotencyKey: randomUUID() },
    );
    expect(out.erased.some((e) => e.column === 'ludy_meetings.transcript_segment.text')).toBe(true);

    // Nobody signed: voided (a draft, and one already sent to a signer) and erased: no title, subject, message, signer, field, token or page text is left.
    for (const id of [draft.envelopeId, inFlight.envelopeId]) {
      expect(await state(id)).toMatchObject({ status: 'voided', title: '[Erased meeting minutes]', subject: null, message: null, signers: '0', pages: '0', tokens: '0', fields: '0' });
    }
    // The invitation mail of the signer of an erased envelope no longer carries its title.
    expect((await mailRows(inFlightSigner)).rows.every((m) => m.subject === null && m.payload === null)).toBe(true);
    // A person signed: the envelope is a record, kept whole (the in-progress one too, with its signer and its mail), and counted.
    expect(await state(signed.envelopeId)).toEqual(signedBefore);
    expect(await state(partlySigned.envelopeId)).toEqual(partlyBefore);
    expect((await mailRows(signedSigner)).rows.some((m) => (m.subject ?? '').length > 0)).toBe(true);
    // An envelope of a meeting the erasure did not touch, and one of another org, are left as they were.
    expect((await state(other.envelopeId)).status).toBe('draft');
    expect(await state(foreign!.envelopeId, orgB)).toEqual(foreignBefore);
    // The answer says what was kept and why: the signed envelopes (2); the unreferenced files of erased unsigned envelopes are deleted (#6129), while audit keeps counts only.
    expect(out.kept.find((k) => k.column === 'ludy_sign.envelope')).toMatchObject({ rows: 2 });
    expect(out.kept.find((k) => k.column === 'ludy_sign.envelope')?.reason).toMatch(/signed/i);
    expect(out.kept.find((k) => k.column === 'ludy_kernel.file')).toBeUndefined();
    const audit = await adminPool!.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' ORDER BY id DESC LIMIT 1",
      [orgId],
    );
    expect(audit.rows[0]?.detail).toMatchObject({ minutes_envelopes_voided: 2, minutes_envelopes_kept: 2, minutes_envelopes_erased: 2 });
    expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain(value);
    // The void leaves a signing event that names the erasure, on the hash chain of each voided envelope, and none on a kept one.
    const events = await adminPool!.query<{ envelope_id: string; payload_json: { reason?: string } }>(
      `SELECT envelope_id, payload_json FROM ludy_sign.signing_event WHERE org_id = $1 AND event_type = 'envelope_voided' AND envelope_id = ANY ($2::uuid[]) ORDER BY envelope_id`,
      [orgId, [draft.envelopeId, inFlight.envelopeId, partlySigned.envelopeId, signed.envelopeId]],
    );
    expect(events.rows.map((r) => r.envelope_id).sort()).toEqual([draft.envelopeId, inFlight.envelopeId].sort());
    expect(events.rows.every((r) => r.payload_json.reason === 'personal_data_erased')).toBe(true);

    // The definer itself: a member who is not an owner is refused with its own error, whatever meetings they name; an owner naming more than 500 meetings is refused.
    const callAs = async (userId: string, meetings: string[]) => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, makeContextToken(userId)]);
        return await client.query('SELECT * FROM ludy_meetings.erase_void_minutes_envelopes($1::uuid[])', [meetings]);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    };
    await expect(callAs(recorderId, [rewritten])).rejects.toMatchObject({ message: 'ERASE_FORBIDDEN' });
    await expect(callAs(ownerId, Array.from({ length: 501 }, () => randomUUID()))).rejects.toMatchObject({ message: 'ERASE_TOO_MANY_MEETINGS' });
  });

  it('keeps the sharing clauses of the erased minutes file refusal honest: a legacy template, or a document of one, that still uses the file lifts the refusal exactly as it does for a live minutes envelope (#6183)', async () => {
    const canReadAs = async (userId: string, fileId: string): Promise<boolean> => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, makeContextToken(userId)]);
        const res = await client.query<{ ok: boolean }>('SELECT ludy_sign.can_read_sign_file($1::uuid) AS ok', [fileId]);
        await client.query('ROLLBACK');
        return res.rows[0]?.ok ?? false;
      } finally {
        client.release();
      }
    };
    const members = [recorderId, ownerId, attendeeId];
    const readsOf = async (fileId: string): Promise<boolean[]> => {
      const out: boolean[] = [];
      for (const userId of members) out.push(await canReadAs(userId, fileId));
      return out;
    };
    // The state the commands cannot make (a confidential minutes file is refused for any template and for a non-minutes envelope) is seeded by superuser SQL, as a legacy row would hold it. The template is older than
    // the envelope, so the later rules of can_read_sign_file treat it as the file's earlier use.
    const legacyTemplate = async (fileId: string, docs?: Array<{ fileId: string; docIndex: number }>): Promise<void> => {
      const fileRow = async (id: string) =>
        (await adminPool!.query<{ storage_key: string; generation: string; sha256: string }>('SELECT storage_key, generation, sha256 FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid', [orgId, id])).rows[0]!;
      // With documents the template's own source is the first document (the sync trigger keeps them equal); otherwise the template uses the file itself.
      const first = docs === undefined ? await fileRow(fileId) : await fileRow(docs[0]!.fileId);
      const templateId = randomUUID();
      await adminPool!.query(
        `INSERT INTO ludy_sign.template (org_id, id, title, source_file_id, source_storage_key, source_generation, source_sha256, created_by, created_at)
         VALUES ($1::uuid, $2::uuid, $3::text, $4::uuid, $5::text, $6::text, $7::text, $8::uuid, '2020-01-01T00:00:00Z')`,
        [orgId, templateId, `Legacy template ${templateId.slice(0, 8)}`, docs === undefined ? fileId : docs[0]!.fileId, first.storage_key, first.generation, first.sha256, ownerId],
      );
      for (const doc of docs ?? []) {
        const row = await fileRow(doc.fileId);
        await adminPool!.query(
          `INSERT INTO ludy_sign.template_document (org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256)
           VALUES ($1::uuid, $2::uuid, $3::smallint, $4::text, $5::uuid, $6::text, $7::text, $8::text)`,
          [orgId, templateId, doc.docIndex, `Legacy document ${doc.docIndex}`, doc.fileId, row.storage_key, row.generation, row.sha256],
        );
      }
    };

    // Two meetings per case: the first is deleted (its unsigned minutes envelope is erased), the second stays (its live minutes envelope is the control). Each pair uses its own file.
    const pair = async (tag: string) => {
      const erasedMeeting = await createSharedMeeting({ visibility: 'org', tag: `${tag}-erased` });
      const liveMeeting = await createSharedMeeting({ visibility: 'org', tag: `${tag}-live` });
      const erased = await createUnsignedMinutesEnvelope(erasedMeeting, `${tag}-erased`, { send: true });
      const live = await createUnsignedMinutesEnvelope(liveMeeting, `${tag}-live`, { send: true });
      return { erasedMeeting, erased, live };
    };
    const erase = async (meetingId: string) => {
      await runtime.execute('meetings.meeting.delete', { meetingId }, { actor: asUser(recorderId), orgId });
    };

    // The template clauses. Without any sharing the erased file is purged; with a legacy template created before the erasure the file stays in ludy_kernel.file and reads as the same template on a live envelope does.
    const plain = await pair('legacy-plain');
    const withTemplate = await pair('legacy-template');
    await legacyTemplate(withTemplate.erased.sourceFileId);
    await legacyTemplate(withTemplate.live.sourceFileId);
    await erase(plain.erasedMeeting);
    await erase(withTemplate.erasedMeeting);
    expect(await readsOf(plain.erased.sourceFileId)).toEqual([false, false, false]);
    const templateErased = await readsOf(withTemplate.erased.sourceFileId);
    const templateControl = await readsOf(withTemplate.live.sourceFileId);
    expect(templateErased).toEqual(templateControl);
    expect(templateControl.some(Boolean)).toBe(true);

    // The template document clauses: the template's own source is another file and the erased file is its second document.
    const withDocument = await pair('legacy-document');
    const otherErased = (await ingestSignFile(asUser(recorderId), `legacy-doc-first-erased-${randomUUID()}`)).fileId;
    const otherLive = (await ingestSignFile(asUser(recorderId), `legacy-doc-first-live-${randomUUID()}`)).fileId;
    await legacyTemplate(withDocument.erased.sourceFileId, [
      { fileId: otherErased, docIndex: 1 },
      { fileId: withDocument.erased.sourceFileId, docIndex: 2 },
    ]);
    await legacyTemplate(withDocument.live.sourceFileId, [
      { fileId: otherLive, docIndex: 1 },
      { fileId: withDocument.live.sourceFileId, docIndex: 2 },
    ]);
    await erase(withDocument.erasedMeeting);
    const documentErased = await readsOf(withDocument.erased.sourceFileId);
    const documentControl = await readsOf(withDocument.live.sourceFileId);
    expect(documentErased).toEqual(documentControl);
    expect(documentControl.some(Boolean)).toBe(true);
  });

  it('enforces le_scope and direct definer caller gating for meeting_minutes pre-send approvers (#6346)', async () => {
    const appDb = createDb(appPool!);
    const branchMemberId = await upsertIdentity(appDb, {
      issuer: 'mtg-hard',
      subject: `branch-${randomUUID()}`,
      email: `branch-${randomUUID()}@mtg-hard.test`,
      name: 'Branch Scoped Member',
    });
    const viewerMemberId = await upsertIdentity(appDb, {
      issuer: 'mtg-hard',
      subject: `viewer-${randomUUID()}`,
      email: `viewer-${randomUUID()}@mtg-hard.test`,
      name: 'Viewer Member',
    });

    const leRow = await adminPool!.query<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid ORDER BY created_at ASC LIMIT 1',
      [orgId],
    );
    const legalEntityId = leRow.rows[0]!.id;

    await adminPool!.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgId, branchMemberId, viewerMemberId],
    );
    await adminPool!.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1::uuid, $2::uuid, 'external_accountant', $3::uuid, $4::uuid)`,
      [orgId, branchMemberId, legalEntityId, ownerId],
    );

    const orgMtgId = await createSharedMeeting({ visibility: 'org', tag: `s9a-org-${randomUUID()}` });
    const attMtgId = await createSharedMeeting({ visibility: 'attendees', tag: `s9a-att-${randomUUID()}` });

    const { envelopeId: orgEnvId } = await createUnsignedMinutesEnvelope(orgMtgId, `s9a-env-${randomUUID()}`);
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: orgEnvId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-pdf-inspect'), orgId },
    );
    const { signerId } = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: orgEnvId,
        signerRole: 'signer',
        roleLabel: 'Nguoi ky',
        name: 'External Signer',
        email: 'external-signer@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(recorderId), orgId },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: orgEnvId,
        fields: [{ signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(recorderId), orgId },
    );

    // Branch-scoped member lacks org-wide '*' le_scope and explicit meeting_reader grant, so approval request refuses them.
    await expect(
      runtime.execute(
        'sign.envelope.approval.request',
        {
          envelopeId: orgEnvId,
          approvalMode: 'sequential',
          approvers: [{ userId: branchMemberId, stepOrder: 1 }],
        },
        { actor: asUser(recorderId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_INVALID_APPROVER', status: 422 });

    // Owner (unrestricted org scope) is accepted cleanly as pre-send approver.
    const approvedReq = await runtime.execute<{ approvalStatus: string }>(
      'sign.envelope.approval.request',
      {
        envelopeId: orgEnvId,
        approvalMode: 'sequential',
        approvers: [{ userId: ownerId, stepOrder: 1 }],
      },
      { actor: asUser(recorderId), orgId },
    );
    expect(approvedReq.approvalStatus).toBe('pending');

    const probeReader = async (callerUserId: string, meetingId: string, targetUserId: string) => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          makeContextToken(callerUserId),
        ]);
        const res = await client.query<{ ok: boolean }>(
          'SELECT ludy_sign.is_meeting_minutes_reader_for_user($1::uuid, $2::uuid, $3::uuid) AS ok',
          [orgId, meetingId, targetUserId],
        );
        await client.query('ROLLBACK');
        return res.rows[0]?.ok ?? false;
      } finally {
        client.release();
      }
    };

    // Viewer / non-reader caller probing directly receives false (zero existence oracle).
    expect(await probeReader(viewerMemberId, orgMtgId, ownerId)).toBe(false);
    expect(await probeReader(branchMemberId, attMtgId, ownerId)).toBe(false);
    // Authorized recorder reads true for owner and false for branch-scoped member on org-visible meeting.
    expect(await probeReader(recorderId, orgMtgId, ownerId)).toBe(true);
    expect(await probeReader(recorderId, orgMtgId, branchMemberId)).toBe(false);
  });

  it('nulls erased source columns while preserving source_sha256 and hash chain, and enforces CHECK and envelope_guard invariants (#6129 Item 1)', async () => {
    const meetingDeleteId = await createSharedMeeting({ visibility: 'org', tag: 'null-col-del' });
    const envDel = await createUnsignedMinutesEnvelope(meetingDeleteId, 'null-col-del', { send: true });
    const shaDel = (
      await adminPool!.query<{ source_sha256: string }>(
        'SELECT source_sha256 FROM ludy_sign.envelope WHERE org_id = $1::uuid AND id = $2::uuid',
        [orgId, envDel.envelopeId],
      )
    ).rows[0]!.source_sha256;

    await runtime.execute('meetings.meeting.delete', { meetingId: meetingDeleteId }, { actor: asUser(recorderId), orgId });

    const delRow = (
      await adminPool!.query<{
        status: string;
        title: string;
        source_file_id: string | null;
        source_storage_key: string | null;
        source_generation: string | null;
        source_sha256: string;
      }>(
        `SELECT status, title, source_file_id, source_storage_key, source_generation, source_sha256
           FROM ludy_sign.envelope
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, envDel.envelopeId],
      )
    ).rows[0]!;
    expect(delRow).toEqual({
      status: 'voided',
      title: '[Erased meeting minutes]',
      source_file_id: null,
      source_storage_key: null,
      source_generation: null,
      source_sha256: shaDel,
    });

    const delEvents = await adminPool!.query<SigningEventChainRow>(
      'SELECT * FROM ludy_sign.signing_event WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY seq ASC',
      [orgId, envDel.envelopeId],
    );
    expect(verifyEventChain(delEvents.rows)).toMatchObject({ valid: true });
    expect(delEvents.rows.at(-1)?.event_type).toBe('envelope_voided');

    // sign.envelope.list and sign.envelope.get hide/404 erased unsigned meeting_minutes envelopes cleanly after source columns become NULL.
    const userList = await runtime.query<{ items: Array<{ id: string }> }>('sign.envelope.list', {}, { actor: asUser(ownerId), orgId });
    expect(userList.items.some((item) => item.id === envDel.envelopeId)).toBe(false);
    await expect(
      runtime.query('sign.envelope.get', { envelopeId: envDel.envelopeId }, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    const recorderList = await runtime.query<{ items: Array<{ id: string }> }>('sign.envelope.list', { limit: 100 }, { actor: asUser(recorderId), orgId });
    expect(recorderList.items.some((item) => item.id === envDel.envelopeId)).toBe(false);
    await expect(
      runtime.query('sign.envelope.get', { envelopeId: envDel.envelopeId }, { actor: asUser(recorderId), orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // CHECK constraints and envelope_guard reject null source_* on non-erased rows and direct clearing attempts.
    const liveFile = await ingestSignFile(asUser(recorderId), `guard-ck-${randomUUID()}`);
    const standalone = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Guard Check Envelope', sourceFileId: liveFile.fileId },
      { actor: asUser(recorderId), orgId },
    );

    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        makeContextToken(ownerId),
      ]);

      await appClient.query('SAVEPOINT sp_null_insert');
      await expect(
        appClient.query(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind,
             source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, created_by
           ) VALUES ($1::uuid, 'Null insert', 'draft', 'parallel', 'standalone', NULL, NULL, NULL, $2, 'pending', $3::uuid)`,
          [orgId, liveFile.sha256, ownerId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_null_insert');

      await appClient.query('SAVEPOINT sp_direct_clear');
      await expect(
        appClient.query(
          `UPDATE ludy_sign.envelope
              SET source_file_id = NULL,
                  source_storage_key = NULL,
                  source_generation = NULL
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, standalone.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_direct_clear');

      await appClient.query('SAVEPOINT sp_spoof_guc');
      await appClient.query(`SELECT pg_catalog.set_config('ludy.sign_meeting_cleanup', $1::text, true)`, [orgId]);
      await expect(
        appClient.query(
          `UPDATE ludy_sign.envelope
              SET source_file_id = NULL,
                  source_storage_key = NULL,
                  source_generation = NULL
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, standalone.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_spoof_guc');
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    const adminClient = await adminPool!.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');

      await adminClient.query('SAVEPOINT sp_ck_partial');
      await expect(
        adminClient.query(
          `UPDATE ludy_sign.envelope
              SET source_storage_key = NULL
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, standalone.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await adminClient.query('ROLLBACK TO SAVEPOINT sp_ck_partial');

      await adminClient.query('SAVEPOINT sp_ck_non_erased');
      await expect(
        adminClient.query(
          `UPDATE ludy_sign.envelope
              SET source_file_id = NULL,
                  source_storage_key = NULL,
                  source_generation = NULL
            WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgId, standalone.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await adminClient.query('ROLLBACK TO SAVEPOINT sp_ck_non_erased');

      await adminClient.query('ROLLBACK');
    } finally {
      adminClient.release();
    }
  });

  it('purges all unreferenced files of multi-doc unsigned minutes envelopes (source, envelope_document, attachment, KYC, CA PAdES) on delete and personal_data.erase, while keeping shared, held, non-FK, and signed files (#6129 Item 2, #6175)', async () => {
    const createRichMultiDocEnvelope = async (meetingId: string, tag: string, opts: { sharedDoc1Id?: string } = {}) => {
      const doc1File = opts.sharedDoc1Id
        ? { fileId: opts.sharedDoc1Id, sha256: '' }
        : await ingestSignFile(asUser(recorderId), `multi-doc1-${tag}`);
      const doc2File = await ingestSignFile(asUser(recorderId), `multi-doc2-${tag}`);
      const padesFile = await ingestSignFile(asSystem('sign-pdf-seal'), `multi-pades-${tag}`, 'sign_sealed');

      const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: `MultiDoc ${tag}`,
          sourceKind: 'meeting_minutes',
          sourceId: meetingId,
          sourceFileId: doc1File.fileId,
        },
        { actor: asUser(recorderId), orgId },
      );
      await runtime.execute(
        'sign.envelope.document.add',
        { envelopeId, sourceFileId: doc2File.fileId, title: `Extra Doc ${tag}` },
        { actor: asUser(recorderId), orgId },
      );

      const { signerId } = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId,
          signerRole: 'signer',
          roleLabel: 'Nguoi ky',
          name: `Signer ${tag}`,
          email: `multi-${tag}@example.com`,
          deliveryMode: 'link',
        },
        { actor: asUser(recorderId), orgId },
      );
      const { fieldIds } = await runtime.execute<{ fieldIds: string[] }>(
        'sign.field.set',
        {
          envelopeId,
          fields: [
            { signerId, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
            { signerId, fieldType: 'attachment', pageNumber: 1, xNorm: 0.4, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: 'Dinh kem', required: true },
          ],
        },
        { actor: asUser(recorderId), orgId },
      );

      const docRows = await adminPool!.query<{ id: string }>(
        'SELECT id FROM ludy_sign.envelope_document WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY doc_index ASC',
        [orgId, envelopeId],
      );
      for (const d of docRows.rows) {
        await workerRuntime.execute(
          'sign.envelope.inspect_complete',
          {
            envelopeId,
            documentId: d.id,
            outcome: 'passed',
            pageCount: 1,
            pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
          },
          { actor: asSystem('sign-pdf-inspect'), orgId },
        );
      }

      const sent = await runtime.execute<{ links: Array<{ signerId: string; token: string }> }>(
        'sign.envelope.send',
        { envelopeId },
        { actor: asUser(recorderId), orgId },
      );
      const tokenSha = hashSigningToken(sent.links[0]!.token);

      const attBytes = Uint8Array.from(Buffer.from(`%PDF-1.4\n% multi-att-${tag}\n%%EOF\n`, 'utf8'));
      const attSha = sha256Hex(attBytes);
      const attRes = await appPool!.query<{ v: { status: string; fileId?: string } }>(
        `SELECT ludy_sign.public_record_attachment(
           $1, $2::uuid, $3, 'application/pdf', $4, $5, $6, $7, $8, 'HardeningTest/1.0'
         ) AS v`,
        [tokenSha, fieldIds[1]!, `att-${tag}.pdf`, attBytes.byteLength, attSha, fileKey(orgId, attSha), contentGeneration(attSha), ipHash],
      );
      expect(attRes.rows[0]?.v.status).toBe('ok');
      const attFileId = attRes.rows[0]!.v.fileId!;

      // Seed KYC check + CA PAdES request pointing to attachment + PAdES file.
      const kycBytes = Uint8Array.from(Buffer.from(`%PDF-1.4\n% multi-kyc-${tag}\n%%EOF\n`, 'utf8'));
      const kycSha = sha256Hex(kycBytes);
      const kycFile = await workerRuntime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `kyc-${tag}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: kycBytes.byteLength,
          sha256: kycSha,
          storageKey: fileKey(orgId, kycSha),
          generation: contentGeneration(kycSha),
          source: 'sign_attachment',
        },
        { actor: asSystem('sign-kyc'), orgId },
      );

      const caConnId = randomUUID();
      await adminPool!.query(
        `INSERT INTO ludy_sign.ca_connection (org_id, id, provider, label, key_id, secret_envelope, created_by)
         VALUES ($1::uuid, $2::uuid, 'sandbox', $3, 'k1', 'sealed', $4::uuid)`,
        [orgId, caConnId, `CA ${tag}`, ownerId],
      );
      const padesMeta = (
        await adminPool!.query<{ storage_key: string; generation: string; sha256: string }>(
          'SELECT storage_key, generation, sha256 FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid',
          [orgId, padesFile.fileId],
        )
      ).rows[0]!;
      await adminPool!.query(
        `INSERT INTO ludy_sign.kyc_check (org_id, envelope_id, field_id, file_id, file_sha256, status, mode)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'matched', 'manual')`,
        [orgId, envelopeId, fieldIds[1]!, kycFile.fileId, kycSha],
      );
      await adminPool!.query(
        `INSERT INTO ludy_sign.ca_signing_request (
           org_id, envelope_id, signer_id, ca_connection_id, provider, idempotency_key,
           digest_sha256, status, pades_file_id, pades_storage_key, pades_generation, pades_sha256, created_by
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'sandbox', $5::uuid, $6, 'signed', $7::uuid, $8, $9, $10, $11::uuid)`,
        [orgId, envelopeId, signerId, caConnId, randomUUID(), sha256Hex(`digest-${tag}`), padesFile.fileId, padesMeta.storage_key, padesMeta.generation, padesMeta.sha256, ownerId],
      );

      return {
        envelopeId,
        doc1FileId: doc1File.fileId,
        doc2FileId: doc2File.fileId,
        attFileId,
        kycFileId: kycFile.fileId,
        padesFileId: padesFile.fileId,
      };
    };

    const getFileKeys = async (ids: string[]) =>
      (
        await adminPool!.query<{ id: string; storage_key: string }>(
          'SELECT id, storage_key FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = ANY ($2::uuid[])',
          [orgId, ids],
        )
      ).rows;

    // 1. Delete meeting with multi-doc unsigned envelope -> all 5 files deleted & queued in blob_doomed.
    const mtgDel = await createSharedMeeting({ visibility: 'org', tag: 'multi-del' });
    const richDel = await createRichMultiDocEnvelope(mtgDel, 'multi-del');
    const delIds = [richDel.doc1FileId, richDel.doc2FileId, richDel.attFileId, richDel.kycFileId, richDel.padesFileId];
    const delKeyMap = new Map((await getFileKeys(delIds)).map((r) => [r.id, r.storage_key]));
    expect(delKeyMap.size).toBe(5);

    await runtime.execute('meetings.meeting.delete', { meetingId: mtgDel }, { actor: asUser(recorderId), orgId });

    expect(await getFileKeys(delIds)).toEqual([]);
    const doomedAfterDel = (
      await adminPool!.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_sign.blob_doomed WHERE storage_key = ANY ($1::text[]) ORDER BY storage_key',
        [[...delKeyMap.values()]],
      )
    ).rows.map((r) => r.storage_key);
    expect(doomedAfterDel).toEqual([...delKeyMap.values()].sort());

    // 2. Protected files: shared with completed envelope, held_until IS NOT NULL, non-FK proposal.source_file_id -> NOT deleted, NOT doomed.
    const mtgProt = await createSharedMeeting({ visibility: 'org', tag: 'multi-prot' });
    const sharedComp = await createCompletedMinutesEnvelope(mtgProt, 'prot-comp');
    const richProt = await createRichMultiDocEnvelope(mtgProt, 'multi-prot', { sharedDoc1Id: sharedComp.sourceFileId });
    // Put held_until on attFileId and a non-FK proposal reference on kycFileId.
    const holdClient = await adminPool!.connect();
    try {
      await holdClient.query('BEGIN');
      await holdClient.query('SET LOCAL session_replication_role = replica');
      await holdClient.query(
        `UPDATE ludy_kernel.file SET held_until = now() + interval '10 years' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, richProt.attFileId],
      );
      await holdClient.query('COMMIT');
    } catch (err) {
      await holdClient.query('ROLLBACK');
      throw err;
    } finally {
      holdClient.release();
    }
    await adminPool!.query(
      `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, source_file_id, eligible_approvers, authors)
       VALUES ($1::uuid, 'test', 'finance.invoice.ingest', 'pending', 'Non-FK protect', '{}'::jsonb, $2::uuid, ARRAY[$3::uuid], '[]'::jsonb)`,
      [orgId, richProt.kycFileId, ownerId],
    );

    const protKeepIds = [sharedComp.sourceFileId, richProt.attFileId, richProt.kycFileId];
    const protPurgeIds = [richProt.doc2FileId, richProt.padesFileId];
    const protKeepKeys = new Map((await getFileKeys(protKeepIds)).map((r) => [r.id, r.storage_key]));
    const protPurgeKeys = new Map((await getFileKeys(protPurgeIds)).map((r) => [r.id, r.storage_key]));

    await runtime.execute('meetings.meeting.delete', { meetingId: mtgProt }, { actor: asUser(recorderId), orgId });

    // Shared, held, and non-FK files remain in ludy_kernel.file and are NOT in blob_doomed; unreferenced doc2 + pades ARE deleted and doomed.
    expect((await getFileKeys(protKeepIds)).map((r) => r.id).sort()).toEqual([...protKeepIds].sort());
    expect(await getFileKeys(protPurgeIds)).toEqual([]);
    const doomedKeep = await adminPool!.query<{ storage_key: string }>(
      'SELECT storage_key FROM ludy_sign.blob_doomed WHERE storage_key = ANY ($1::text[])',
      [[...protKeepKeys.values()]],
    );
    expect(doomedKeep.rows).toEqual([]);
    const doomedPurge = await adminPool!.query<{ storage_key: string }>(
      'SELECT storage_key FROM ludy_sign.blob_doomed WHERE storage_key = ANY ($1::text[]) ORDER BY storage_key',
      [[...protPurgeKeys.values()]],
    );
    expect(doomedPurge.rows.map((r) => r.storage_key)).toEqual([...protPurgeKeys.values()].sort());

    // 3. Personal-data erase on multi-doc unsigned envelope purges its files while keeping signed/completed files intact.
    const eraseVal = 'multi.erase.6129@erase.test';
    const mtgErase = await createSharedMeeting({ visibility: 'org', tag: 'multi-erase' });
    await adminPool!.query(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 5, 'Minh', $4, 'published')`,
      [orgId, randomUUID(), mtgErase, `Noi dung can xoa ${eraseVal}`],
    );
    const richErase = await createRichMultiDocEnvelope(mtgErase, 'multi-erase');
    const signedKeep = await createCompletedMinutesEnvelope(mtgErase, 'multi-erase-comp', { withAttachment: true });
    const eraseIds = [richErase.doc1FileId, richErase.doc2FileId, richErase.attFileId, richErase.kycFileId, richErase.padesFileId];
    const eraseKeys = new Map((await getFileKeys(eraseIds)).map((r) => [r.id, r.storage_key]));

    await runtime.execute(
      'kernel.personal_data.erase',
      { value: eraseVal },
      { actor: { ...asMfa(ownerId), sessionId: randomUUID() }, orgId, idempotencyKey: randomUUID() },
    );

    expect(await getFileKeys(eraseIds)).toEqual([]);
    expect((await getFileKeys([signedKeep.sourceFileId, signedKeep.sealedFileId, signedKeep.certFileId, signedKeep.attachmentFileId!])).length).toBe(4);
    const doomedErase = await adminPool!.query<{ storage_key: string }>(
      'SELECT storage_key FROM ludy_sign.blob_doomed WHERE storage_key = ANY ($1::text[]) ORDER BY storage_key',
      [[...eraseKeys.values()]],
    );
    expect(doomedErase.rows.map((r) => r.storage_key)).toEqual([...eraseKeys.values()].sort());
  });

  it('enforces privilege matrix on blob_doomed/blob_claim/blob_done/sign_purge_unreferenced_files and sweeps blobs safely via sweepSignBlobs (#6129 Item 2)', async () => {
    // 1. Direct access to ludy_sign.blob_doomed, worker functions, and kernel purge helper refused for wrong roles/contexts.
    const appClient = await appPool!.connect();
    try {
      await expect(appClient.query('SELECT * FROM ludy_sign.blob_doomed')).rejects.toMatchObject({ code: '42501' });
      await expect(appClient.query('SELECT * FROM ludy_sign.blob_claim(10)')).rejects.toMatchObject({ code: '42501' });
      await expect(appClient.query('SELECT ludy_sign.blob_done($1::text[])', [['x']])).rejects.toMatchObject({ code: '42501' });
      await expect(
        appClient.query('SELECT * FROM ludy_kernel.sign_purge_unreferenced_files($1::uuid, $2::uuid[])', [orgId, [randomUUID()]]),
      ).rejects.toMatchObject({ code: '42501' });

      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, makeContextToken(ownerId)]);
      await appClient.query('SAVEPOINT sp_app_user_doomed');
      await expect(appClient.query('SELECT * FROM ludy_sign.blob_doomed')).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_app_user_doomed');
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    const wClient = await workerPool!.connect();
    try {
      await expect(wClient.query('SELECT * FROM ludy_sign.blob_doomed')).rejects.toMatchObject({ code: '42501' });
      await expect(
        wClient.query('SELECT * FROM ludy_kernel.sign_purge_unreferenced_files($1::uuid, $2::uuid[])', [orgId, [randomUUID()]]),
      ).rejects.toMatchObject({ code: '42501' });

      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await wClient.query('SAVEPOINT sp_worker_org_claim');
      await expect(wClient.query('SELECT * FROM ludy_sign.blob_claim(10)')).rejects.toMatchObject({ message: 'SIGN_WORKER_ONLY' });
      await wClient.query('ROLLBACK TO SAVEPOINT sp_worker_org_claim');
      await wClient.query('SAVEPOINT sp_worker_org_done');
      await expect(wClient.query('SELECT ludy_sign.blob_done($1::text[])', [['x']])).rejects.toMatchObject({ message: 'SIGN_WORKER_ONLY' });
      await wClient.query('ROLLBACK TO SAVEPOINT sp_worker_org_done');
      await wClient.query('ROLLBACK');
    } finally {
      wClient.release();
    }

    // 2. Drain any prior doomed rows, then verify sweepSignBlobs behavior across unreferenced, org_referenced_blobs, and failing deletes.
    await adminPool!.query('DELETE FROM ludy_sign.blob_doomed');

    const unrefKey = fileKey(orgId, sha256Hex(`sweep-unref-${randomUUID()}`));
    const hrRefFile = await ingestSignFile(asUser(recorderId), `sweep-hr-ref-${randomUUID()}`);
    const hrRefKey = fileKey(orgId, hrRefFile.sha256);
    const failKey = fileKey(orgId, sha256Hex(`sweep-fail-${randomUUID()}`));

    // Reference hrRefKey via a surviving ludy_kernel.file row (so org_referenced_blobs returns it).
    await adminPool!.query(
      `INSERT INTO ludy_sign.blob_doomed (storage_key, not_before)
       VALUES ($1, now() - interval '1 minute'), ($2, now() - interval '1 minute'), ($3, now() - interval '1 minute')`,
      [unrefKey, hrRefKey, failKey],
    );

    const deletedCalls: Array<{ key: string; options: BlobDeleteOptions | undefined }> = [];
    const present = new Set<string>([unrefKey, hrRefKey, failKey]);
    const failing = new Set<string>([failKey]);
    const store: BlobStore = {
      async put() {
        return 'content:stub';
      },
      async get() {
        return new Uint8Array();
      },
      async delete(key: string, options?: BlobDeleteOptions) {
        deletedCalls.push({ key, options });
        if (failing.has(key)) throw new Error('simulated storage error');
        present.delete(key);
      },
    };

    const count = await sweepSignBlobs({ workerDb, store, force: true });
    expect(count).toBe(1);
    expect(deletedCalls).toEqual([
      { key: unrefKey, options: { retention: 'expire' } },
      { key: failKey, options: { retention: 'expire' } },
    ]);
    expect(present.has(unrefKey)).toBe(false);
    expect(present.has(hrRefKey)).toBe(true);
    expect(present.has(failKey)).toBe(true);

    // unrefKey and hrRefKey were acked via blob_done; failKey remains leased (claimed_until > now(), attempts = 1).
    const remaining = await adminPool!.query<{ storage_key: string; attempts: number; leased: boolean }>(
      `SELECT storage_key, attempts, (claimed_until > now()) AS leased
         FROM ludy_sign.blob_doomed
        ORDER BY storage_key`,
    );
    expect(remaining.rows).toEqual([{ storage_key: failKey, attempts: 1, leased: true }]);

    // While leased, another sweep skips failKey.
    expect(await sweepSignBlobs({ workerDb, store, force: true })).toBe(0);

    // Once lease expires and storage stops failing, sweepSignBlobs deletes failKey and drains blob_doomed.
    failing.delete(failKey);
    await adminPool!.query(`UPDATE ludy_sign.blob_doomed SET claimed_until = now() - interval '1 minute' WHERE storage_key = $1`, [failKey]);
    expect(await sweepSignBlobs({ workerDb, store, force: true })).toBe(1);
    expect(present.has(failKey)).toBe(false);
    expect((await adminPool!.query('SELECT storage_key FROM ludy_sign.blob_doomed')).rows).toEqual([]);
  });

  it('keeps shared source_file_id readable via coexisting completed minutes envelope after delete/erase and for legacy non-null erased rows (#6196)', async () => {
    const appDb = createDb(appPool!);
    const outsiderId = await upsertIdentity(appDb, {
      issuer: 'mtg-hard',
      subject: `outsider-6196-${randomUUID()}`,
      email: `outsider-6196-${randomUUID()}@mtg-hard.test`,
      name: 'Outsider 6196',
    });
    await adminPool!.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgId, outsiderId],
    );

    const canReadAs = async (userId: string, fileId: string): Promise<boolean> => {
      const client = await appPool!.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
          orgId,
          makeContextToken(userId),
        ]);
        const res = await client.query<{ ok: boolean }>('SELECT ludy_sign.can_read_sign_file($1::uuid) AS ok', [fileId]);
        await client.query('ROLLBACK');
        return res.rows[0]?.ok ?? false;
      } finally {
        client.release();
      }
    };

    const restoreLegacyErasedSource = async (envelopeId: string, fileId: string): Promise<void> => {
      const meta = (
        await adminPool!.query<{ storage_key: string; generation: string }>(
          'SELECT storage_key, generation FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid',
          [orgId, fileId],
        )
      ).rows[0]!;
      await adminPool!.query(
        `UPDATE ludy_sign.envelope
            SET source_file_id = $3::uuid,
                source_storage_key = $4::text,
                source_generation = $5::text
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, envelopeId, fileId, meta.storage_key, meta.generation],
      );
    };

    // a1. meetings.meeting.delete on org-visible meeting: shared source_file_id stays readable for recorder and owner; unshared erased file is false for all.
    const mtgDelOrg = await createSharedMeeting({ visibility: 'org', tag: '6196-del-org' });
    const sharedDelOrgSrc = await ingestSignFile(asUser(recorderId), `6196-del-org-shared-${randomUUID()}`);
    const delOrgOnlySrc = await ingestSignFile(asUser(recorderId), `6196-del-org-only-${randomUUID()}`);
    await createCompletedMinutesEnvelope(mtgDelOrg, '6196-del-org-comp', { sourceFileId: sharedDelOrgSrc.fileId });
    const unsDelOrgShared = await createUnsignedMinutesEnvelope(mtgDelOrg, '6196-del-org-uns-shared', {
      send: true,
      sourceFileId: sharedDelOrgSrc.fileId,
    });
    await createUnsignedMinutesEnvelope(mtgDelOrg, '6196-del-org-uns-only', {
      send: true,
      sourceFileId: delOrgOnlySrc.fileId,
    });
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgDelOrg }, { actor: asUser(recorderId), orgId });

    expect(await canReadAs(recorderId, sharedDelOrgSrc.fileId)).toBe(true);
    expect(await canReadAs(ownerId, sharedDelOrgSrc.fileId)).toBe(true);
    expect(await canReadAs(outsiderId, sharedDelOrgSrc.fileId)).toBe(true);
    expect(await canReadAs(recorderId, delOrgOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, delOrgOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(outsiderId, delOrgOnlySrc.fileId)).toBe(false);

    // a2. meetings.meeting.owner_delete on attendees-only meeting: shared source_file_id readable for recorder and attendee, false for outsider and non-attendee owner.
    const mtgDelAtt = await createSharedMeeting({ visibility: 'attendees', tag: '6196-del-att' });
    const sharedAttSrc = await ingestSignFile(asUser(recorderId), `6196-del-att-shared-${randomUUID()}`);
    const delAttOnlySrc = await ingestSignFile(asUser(recorderId), `6196-del-att-only-${randomUUID()}`);
    await createCompletedMinutesEnvelope(mtgDelAtt, '6196-del-att-comp', { sourceFileId: sharedAttSrc.fileId });
    const unsDelAttShared = await createUnsignedMinutesEnvelope(mtgDelAtt, '6196-del-att-uns-shared', {
      send: true,
      sourceFileId: sharedAttSrc.fileId,
    });
    await createUnsignedMinutesEnvelope(mtgDelAtt, '6196-del-att-uns-only', {
      send: true,
      sourceFileId: delAttOnlySrc.fileId,
    });
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: mtgDelAtt }, { actor: asMfa(ownerId), orgId });

    expect(await canReadAs(recorderId, sharedAttSrc.fileId)).toBe(true);
    expect(await canReadAs(attendeeId, sharedAttSrc.fileId)).toBe(true);
    expect(await canReadAs(outsiderId, sharedAttSrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, sharedAttSrc.fileId)).toBe(false);
    expect(await canReadAs(recorderId, delAttOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, delAttOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(outsiderId, delAttOnlySrc.fileId)).toBe(false);

    // a3. kernel.personal_data.erase on org-visible meeting: shared source_file_id stays readable for recorder and owner; unshared erased file is false for all.
    const eraseVal = `shared.6196.${randomUUID()}@erase.test`;
    const mtgErase = await createSharedMeeting({ visibility: 'org', tag: '6196-erase-org' });
    await adminPool!.query(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 5, 'Minh', $4, 'published')`,
      [orgId, randomUUID(), mtgErase, `Noi dung hop ${eraseVal}`],
    );
    const sharedEraseSrc = await ingestSignFile(asUser(recorderId), `6196-erase-shared-${randomUUID()}`);
    const eraseOnlySrc = await ingestSignFile(asUser(recorderId), `6196-erase-only-${randomUUID()}`);
    await createCompletedMinutesEnvelope(mtgErase, '6196-erase-comp', { sourceFileId: sharedEraseSrc.fileId });
    const unsEraseShared = await createUnsignedMinutesEnvelope(mtgErase, '6196-erase-uns-shared', {
      send: true,
      sourceFileId: sharedEraseSrc.fileId,
    });
    await createUnsignedMinutesEnvelope(mtgErase, '6196-erase-uns-only', {
      send: true,
      sourceFileId: eraseOnlySrc.fileId,
    });
    await runtime.execute(
      'kernel.personal_data.erase',
      { value: eraseVal },
      { actor: { ...asMfa(ownerId), sessionId: randomUUID() }, orgId, idempotencyKey: randomUUID() },
    );

    expect(await canReadAs(recorderId, sharedEraseSrc.fileId)).toBe(true);
    expect(await canReadAs(ownerId, sharedEraseSrc.fileId)).toBe(true);
    expect(await canReadAs(outsiderId, sharedEraseSrc.fileId)).toBe(true);
    expect(await canReadAs(recorderId, eraseOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, eraseOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(outsiderId, eraseOnlySrc.fileId)).toBe(false);

    // b. Defense-in-depth: legacy erased unsigned minutes rows retaining non-null (source_file_id, source_storage_key, source_generation)
    // still allow reading shared source_file_id via the coexisting completed envelope, while Block 1 still refuses an unshared legacy erased file.
    await restoreLegacyErasedSource(unsDelOrgShared.envelopeId, sharedDelOrgSrc.fileId);
    await restoreLegacyErasedSource(unsDelAttShared.envelopeId, sharedAttSrc.fileId);
    await restoreLegacyErasedSource(unsEraseShared.envelopeId, sharedEraseSrc.fileId);

    expect(await canReadAs(recorderId, sharedDelOrgSrc.fileId)).toBe(true);
    expect(await canReadAs(ownerId, sharedDelOrgSrc.fileId)).toBe(true);
    expect(await canReadAs(recorderId, sharedAttSrc.fileId)).toBe(true);
    expect(await canReadAs(attendeeId, sharedAttSrc.fileId)).toBe(true);
    expect(await canReadAs(outsiderId, sharedAttSrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, sharedAttSrc.fileId)).toBe(false);
    expect(await canReadAs(recorderId, sharedEraseSrc.fileId)).toBe(true);
    expect(await canReadAs(ownerId, sharedEraseSrc.fileId)).toBe(true);

    const mtgLegacyOnly = await createSharedMeeting({ visibility: 'org', tag: '6196-legacy-only' });
    const legacyOnlySrc = await ingestSignFile(asUser(recorderId), `6196-legacy-only-${randomUUID()}`);
    const unsLegacyOnly = await createUnsignedMinutesEnvelope(mtgLegacyOnly, '6196-legacy-only', {
      send: true,
      sourceFileId: legacyOnlySrc.fileId,
    });
    const holdClient = await adminPool!.connect();
    try {
      await holdClient.query('BEGIN');
      await holdClient.query('SET LOCAL session_replication_role = replica');
      await holdClient.query(
        `UPDATE ludy_kernel.file SET held_until = now() + interval '10 years' WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, legacyOnlySrc.fileId],
      );
      await holdClient.query('COMMIT');
    } catch (err) {
      await holdClient.query('ROLLBACK');
      throw err;
    } finally {
      holdClient.release();
    }
    await runtime.execute('meetings.meeting.delete', { meetingId: mtgLegacyOnly }, { actor: asUser(recorderId), orgId });
    await restoreLegacyErasedSource(unsLegacyOnly.envelopeId, legacyOnlySrc.fileId);

    expect(await canReadAs(recorderId, legacyOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(ownerId, legacyOnlySrc.fileId)).toBe(false);
    expect(await canReadAs(outsiderId, legacyOnlySrc.fileId)).toBe(false);
  });
});
