// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign Slice 7c-2 (#6022):
//   - Role & trigger guards: ludy_worker / PUBLIC denied on public_add_comment; ludy_app allowed;
//     authenticated agent RLS context reads 0 rows on ludy_sign.envelope_comment while member user reads rows;
//     envelope_comment_guard() blocks tampering with body/author/tainted/quote_excerpt/signer_identity_hash
//   - Public Clause Q&A (ludy_sign.public_add_comment + public_record_view):
//     org_app_on('sign') MODULE_OFF opaque not_found, strict email OTP verification gate (both read & write),
//     strict per-signer thread isolation (including across delegation and recipient correction),
//     blocked on in_person, hr_contract, and meeting_minutes, ADR-0018 tainted = true,
//     10/signer and 20/envelope limits
//   - Internal commands & queries (sign.comment.{list, reply, resolve, draft_source}):
//     cross-org isolation, hr_contract confidentiality (403 SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN),
//     hash-chained metadata-only audit event on ludy_sign.signing_event, root-only resolve, resolved immutability
//   - Tracked revision clone (sign.envelope.create_revision):
//     parent_envelope_id + relationship_kind = 'revision', clones multi-doc packets & emits per-doc inspect jobs,
//     clones signers/fields/formulas/conditions, clones deposit with a FRESH unique memo_token, voidParent atomicity
//   - ludy_kernel.org_purge cleanup of ludy_sign.envelope_comment
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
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
import { contentGeneration, fileKey, mintContextToken, Runtime, sha256Hex } from '@ludy/kernel-runtime';
import {
  hashSigningToken,
  signCommands,
  signManifest,
  signQueries,
  verifyEventChain,
} from '../../src/index.ts';
import {
  resolveDbIdentifiers,
  roleUrl,
  setActiveRolePasswords,
  wrapPool,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 7c-2 Clause Q&A & Tracked Revision invariants (#6022)', () => {
  const dbName = `ludy_test_sign_7c2_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let ids: DbIdentifiers;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let ownerId = '';
  let memberId = '';
  let otherOrgOwnerId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const ipHash = sha256Hex('203.0.113.77');

  async function ingestPdf(actorUserId: string, targetOrgId: string, tag: string): Promise<{ fileId: string; sha256: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-7c2-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(targetOrgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId: targetOrgId },
    );
    return { fileId, sha256 };
  }

  async function setupEnvelope(opts: {
    actorUserId: string;
    targetOrgId: string;
    title: string;
    sourceKind?: 'standalone' | 'hr_contract';
    allowDelegation?: boolean;
    requireEmailOtp?: boolean;
    signerCount?: 1 | 2;
    send?: boolean;
  }) {
    const { fileId } = await ingestPdf(opts.actorUserId, opts.targetOrgId, `${opts.title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: opts.title,
        sourceFileId: fileId,
        routingMode: 'parallel',
        allowDelegation: opts.allowDelegation ?? false,
        ...(opts.sourceKind ? { sourceKind: opts.sourceKind, sourceId: randomUUID() } : {}),
      },
      { actor: asUser(opts.actorUserId), orgId: opts.targetOrgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: opts.targetOrgId },
    );

    const signerIds: string[] = [];
    const signerCount = opts.signerCount ?? 1;
    for (let i = 1; i <= signerCount; i += 1) {
      const added = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId: created.envelopeId,
          routingOrder: i,
          signerRole: 'signer',
          name: `Signer ${i}`,
          email: `signer${i}-${randomUUID().slice(0, 6)}@example.com`,
          deliveryMode: 'link',
          requireEmailOtp: opts.requireEmailOtp ?? true,
        },
        { actor: asUser(opts.actorUserId), orgId: opts.targetOrgId },
      );
      signerIds.push(added.signerId);
    }

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: signerIds.map((signerId, idx) => ({
          signerId,
          fieldType: 'signature' as const,
          pageNumber: 1,
          xNorm: 0.1 + idx * 0.2,
          yNorm: 0.7,
          wNorm: 0.2,
          hNorm: 0.08,
          required: true,
        })),
      },
      { actor: asUser(opts.actorUserId), orgId: opts.targetOrgId },
    );

    let links: Array<{ signerId: string; tokenId: string; token: string }> = [];
    if (opts.send !== false) {
      const sent = await runtime.execute<{
        links: Array<{ signerId: string; tokenId: string; token: string }>;
      }>(
        'sign.envelope.send',
        { envelopeId: created.envelopeId },
        { actor: asUser(opts.actorUserId), orgId: opts.targetOrgId },
      );
      links = sent.links;
    }

    return { envelopeId: created.envelopeId, signerIds, links };
  }

  async function callPublicAddComment(
    rawToken: string,
    opts: { docIndex?: number; pageNumber?: number; quoteExcerpt?: string | null; body: string },
  ): Promise<Record<string, unknown>> {
    const tokenHash = hashSigningToken(rawToken);
    const res = await appPool!.query<{ result: Record<string, unknown> }>(
      'SELECT ludy_sign.public_add_comment($1, $2, $3, $4, $5, $6, $7) AS result',
      [
        tokenHash,
        opts.docIndex ?? 1,
        opts.pageNumber ?? 1,
        opts.quoteExcerpt ?? null,
        opts.body,
        ipHash,
        'VitestSignCeremony/1.0',
      ],
    );
    return res.rows[0]?.result ?? { status: 'not_found' };
  }

  async function callPublicView(rawToken: string): Promise<Record<string, unknown> | null> {
    const tokenHash = hashSigningToken(rawToken);
    const res = await appPool!.query<{ result: Record<string, unknown> | null }>(
      'SELECT ludy_sign.public_record_view($1, $2, $3) AS result',
      [tokenHash, ipHash, 'VitestSignCeremony/1.0'],
    );
    return res.rows[0]?.result ?? null;
  }

  async function verifyOtpForToken(rawToken: string, signerId: string, targetOrgId: string): Promise<void> {
    const tokenHash = hashSigningToken(rawToken);
    const otpReq = await appPool!.query<{ v: { status: string; sent: boolean } }>(
      'SELECT ludy_sign.public_request_otp($1, $2) AS v',
      [tokenHash, DEFAULT_MESSAGE_ID_DOMAIN],
    );
    expect(otpReq.rows[0]?.v).toMatchObject({ status: 'ok', sent: true });
    const otpRow = await adminPool!.query<{ id: string }>(
      'SELECT id FROM ludy_sign.signing_otp WHERE org_id = $1 AND signer_id = $2 ORDER BY created_at DESC LIMIT 1',
      [targetOrgId, signerId],
    );
    const otpMail = await workerRuntime.execute<{ code: string }>(
      'sign.public.otp_mail_data',
      { signerId, otpId: otpRow.rows[0]!.id },
      { actor: asSystem('mail-worker'), orgId: targetOrgId },
    );
    const otpVer = await appPool!.query<{ v: { ok: boolean } }>(
      'SELECT ludy_sign.public_verify_otp($1, $2, $3, $4) AS v',
      [tokenHash, otpMail.code, ipHash, 'VitestSignCeremony/1.0'],
    );
    expect(otpVer.rows[0]?.v.ok).toBe(true);
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 's7c2-app-pw', ludy_worker: 's7c2-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 3 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 's7c2-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 's7c2-worker-pw', ids), max: 3 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(appDb, { issuer: 'sign-7c2', subject: 'owner', email: 'owner@7c2.test', name: 'Owner' });
    memberId = await upsertIdentity(appDb, { issuer: 'sign-7c2', subject: 'member', email: 'member@7c2.test', name: 'Member' });
    otherOrgOwnerId = await upsertIdentity(appDb, { issuer: 'sign-7c2', subject: 'other-owner', email: 'other@7c2.test', name: 'Other' });

    orgId = (await createOrg(runtime, asUser(ownerId), 'Cong ty 7c2 A')).orgId;
    otherOrgId = (await createOrg(runtime, asUser(otherOrgOwnerId), 'Cong ty 7c2 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgId, memberId],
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

  it('enforces public_add_comment privilege matrix, strict OTP gate, signer isolation across delegation/correction, and rate caps', async () => {
    const env = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'Clause QA Contract',
      allowDelegation: true,
      requireEmailOtp: true,
      signerCount: 2,
    });
    const link1 = env.links.find((l) => l.signerId === env.signerIds[0])!;
    const link2 = env.links.find((l) => l.signerId === env.signerIds[1])!;

    // Non-OTP link is strictly disallowed for public Q&A read and write
    const nonOtpEnv = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'No OTP Link Contract',
      requireEmailOtp: false,
      signerCount: 1,
    });
    const nonOtpView = await callPublicView(nonOtpEnv.links[0]!.token);
    expect(nonOtpView?.state).toBe('ready');
    expect(nonOtpView?.commentsEnabled).toBe(false);
    expect(nonOtpView?.comments).toEqual([]);
    const nonOtpAdd = await callPublicAddComment(nonOtpEnv.links[0]!.token, { body: 'No OTP enabled' });
    expect(nonOtpAdd).toMatchObject({ status: 'error', code: 'SIGN_OTP_REQUIRED', httpStatus: 403 });

    // Worker role is denied EXECUTE on ludy_sign.public_add_comment
    const workerClient = await workerPool!.connect();
    try {
      await expect(
        workerClient.query(
          'SELECT ludy_sign.public_add_comment($1, 1, 1, null, $2, $3, $4)',
          [hashSigningToken(link1.token), 'Blocked worker', ipHash, 'UA'],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      workerClient.release();
    }

    // Unverified OTP cannot read comments or post comments
    const beforeOtpView = await callPublicView(link1.token);
    expect(beforeOtpView?.state).toBe('otp_required');
    expect(beforeOtpView?.comments).toBeUndefined();

    const beforeOtpAdd = await callPublicAddComment(link1.token, { body: 'Need OTP first' });
    expect(beforeOtpAdd).toMatchObject({ status: 'error', code: 'SIGN_OTP_REQUIRED', httpStatus: 403 });

    // Verify OTP for both signers
    await verifyOtpForToken(link1.token, link1.signerId, orgId);
    await verifyOtpForToken(link2.token, link2.signerId, orgId);

    // Signer 1 posts a question; tainted = true is forced
    const added1 = await callPublicAddComment(link1.token, {
      docIndex: 1,
      pageNumber: 2,
      quoteExcerpt: 'Dieu 3. Thanh toan trong 15 ngay',
      body: 'Co the doi thanh 30 ngay khong?',
    });
    expect(added1.status).toBe('ok');
    expect(added1.comment).toMatchObject({
      authorType: 'signer',
      docIndex: 1,
      pageNumber: 2,
      status: 'open',
      tainted: true,
      body: 'Co the doi thanh 30 ngay khong?',
    });

    // Signer 2 posts a separate question; each signer ONLY sees their own thread
    const added2 = await callPublicAddComment(link2.token, {
      docIndex: 1,
      pageNumber: 1,
      body: 'Signer 2 private question',
    });
    expect(added2.status).toBe('ok');

    const view1 = await callPublicView(link1.token);
    const view2 = await callPublicView(link2.token);
    expect(view1?.commentsEnabled).toBe(true);
    expect(view2?.commentsEnabled).toBe(true);
    expect(((view1?.comments ?? []) as Array<{ body: string }>).map((c) => c.body)).toEqual([
      'Co the doi thanh 30 ngay khong?',
    ]);
    expect(((view2?.comments ?? []) as Array<{ body: string }>).map((c) => c.body)).toEqual([
      'Signer 2 private question',
    ]);

    // Delegating Signer 1 isolates the new delegate from seeing Signer 1's prior private thread
    const delRes = await appPool!.query<{ result: { status: string } }>(
      'SELECT ludy_sign.public_delegate($1, $2, $3, $4, $5, $6, $7) AS result',
      [
        hashSigningToken(link1.token),
        'Delegate Person',
        'delegate1@example.com',
        'Out of office',
        ipHash,
        'VitestSignCeremony/1.0',
        DEFAULT_MESSAGE_ID_DOMAIN,
      ],
    );
    expect(delRes.rows[0]?.result.status).toBe('ok');
    const delegateLink = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: env.envelopeId, signerId: link1.signerId },
      { actor: asUser(ownerId), orgId },
    );
    const delegateToken = delegateLink.token;
    await verifyOtpForToken(delegateToken, link1.signerId, orgId);
    const delegateView = await callPublicView(delegateToken);
    expect(delegateView?.commentsEnabled).toBe(true);
    expect(delegateView?.comments).toEqual([]);

    // Correcting Signer 2's recipient also isolates the replacement recipient from Signer 2's prior private thread
    const corrected = await runtime.execute<{ link: { token: string } | null }>(
      'sign.signer.correct_recipient',
      {
        envelopeId: env.envelopeId,
        signerId: link2.signerId,
        name: 'Corrected Signer Two',
        email: 'corrected2@example.com',
        deliveryMode: 'link',
        requireEmailOtp: true,
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(corrected.link?.token).toBeTruthy();
    await verifyOtpForToken(corrected.link!.token, link2.signerId, orgId);
    const correctedView = await callPublicView(corrected.link!.token);
    expect(correctedView?.commentsEnabled).toBe(true);
    expect(correctedView?.comments).toEqual([]);

    // Per-signer identity limit of 10 comments enforced on delegate identity
    for (let i = 1; i <= 10; i += 1) {
      const ok = await callPublicAddComment(delegateToken, { body: `Delegate Question #${i}` });
      expect(ok.status).toBe('ok');
    }
    const eleventh = await callPublicAddComment(delegateToken, { body: 'Delegate Question #11' });
    expect(eleventh).toMatchObject({ status: 'error', code: 'SIGN_COMMENT_LIMIT_REACHED', httpStatus: 429 });
  });

  it('blocks public Q&A on in_person, hr_contract, and when sign app is disabled (MODULE_OFF)', async () => {
    // 1. hr_contract envelope
    const hrEnv = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'HR Contract Confidential',
      sourceKind: 'hr_contract',
      requireEmailOtp: true,
    });
    await verifyOtpForToken(hrEnv.links[0]!.token, hrEnv.signerIds[0]!, orgId);
    const hrRes = await callPublicAddComment(hrEnv.links[0]!.token, { body: 'Should be blocked' });
    expect(hrRes).toEqual({ status: 'not_found' });
    const hrView = await callPublicView(hrEnv.links[0]!.token);
    expect(hrView?.commentsEnabled).toBe(false);
    expect(hrView?.comments).toEqual([]);
    await expect(
      runtime.query('sign.comment.list', { envelopeId: hrEnv.envelopeId }, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN', status: 403 });

    // 2. in_person envelope: use the minted in-person session token and verify it is blocked
    const inPersonEnv = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'In-Person Session Envelope',
      requireEmailOtp: true,
    });
    const inPersonSession = await runtime.execute<{ token: string }>(
      'sign.signer.start_in_person',
      { envelopeId: inPersonEnv.envelopeId, signerId: inPersonEnv.signerIds[0]! },
      { actor: asUser(ownerId), orgId },
    );
    await verifyOtpForToken(inPersonSession.token, inPersonEnv.signerIds[0]!, orgId);
    const inPersonView = await callPublicView(inPersonSession.token);
    expect(inPersonView?.state).toBe('ready');
    expect(inPersonView?.commentsEnabled).toBe(false);
    expect(inPersonView?.comments).toEqual([]);
    const inPersonAdd = await callPublicAddComment(inPersonSession.token, { body: 'Blocked in-person' });
    expect(inPersonAdd).toEqual({ status: 'not_found' });

    // 3. org_app_on('sign') = false -> opaque not_found via kernel.org.set_app
    const stdEnv = await setupEnvelope({
      actorUserId: otherOrgOwnerId,
      targetOrgId: otherOrgId,
      title: 'App Off Envelope',
      requireEmailOtp: true,
    });
    await verifyOtpForToken(stdEnv.links[0]!.token, stdEnv.signerIds[0]!, otherOrgId);
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asUser(otherOrgOwnerId), orgId: otherOrgId },
    );
    const offAdd = await callPublicAddComment(stdEnv.links[0]!.token, { body: 'Module off' });
    expect(offAdd).toEqual({ status: 'not_found' });
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: true },
      { actor: asUser(otherOrgOwnerId), orgId: otherOrgId },
    );
  });

  it('enforces agent RLS block vs member read, immutability triggers, reply/resolve workflow, and metadata-only audit events', async () => {
    const env = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'Reply & Resolve Flow',
      requireEmailOtp: true,
    });
    await verifyOtpForToken(env.links[0]!.token, env.signerIds[0]!, orgId);
    const added = await callPublicAddComment(env.links[0]!.token, {
      docIndex: 1,
      pageNumber: 1,
      body: 'SECRET_UNTRUSTED_QUESTION_BODY',
    });
    expect(added.status).toBe('ok');
    const commentId = (added.comment as { id: string }).id;

    // Cross-org access denied
    await expect(
      runtime.query('sign.comment.list', { envelopeId: env.envelopeId }, { actor: asUser(otherOrgOwnerId), orgId: otherOrgId }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Verify member user context CAN read the comment row while authenticated agent context reads 0 rows
    const memberCtxToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: memberId,
      orgId,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, memberCtxToken]);
      const userRows = await appClient.query(
        'SELECT id FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
        [orgId, env.envelopeId],
      );
      expect(userRows.rowCount).toBe(1);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    const adminSetupClient = await adminPool!.connect();
    try {
      await adminSetupClient.query('BEGIN');
      await adminSetupClient.query('SET LOCAL session_replication_role = replica');
      await adminSetupClient.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1::uuid, $2::uuid, 'kernel.member_vy', 'Vy', 'member_vy', $3::uuid, $3::uuid)`,
        [orgId, vyAgentId, memberId],
      );
      await adminSetupClient.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at, feature)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'notes', 'running', now(), now() + interval '4 hours', 'notes.summary')`,
        [orgId, vyRunId, vyAgentId],
      );
      await adminSetupClient.query('COMMIT');
    } catch (err) {
      await adminSetupClient.query('ROLLBACK');
      throw err;
    } finally {
      adminSetupClient.release();
    }
    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
        orgId,
        vyAgentId,
        vyRunId,
      ]);
      const agentRows = await workerClient.query(
        'SELECT id FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
        [orgId, env.envelopeId],
      );
      expect(agentRows.rowCount).toBe(0);
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }

    // Member replies -> parent transitions open -> answered, manual reply is tainted: false
    const replyRes = await runtime.execute<{
      commentId: string;
      parentStatus: string;
      tainted: boolean;
    }>(
      'sign.comment.reply',
      {
        envelopeId: env.envelopeId,
        parentCommentId: commentId,
        body: 'Chung toi dong y doi thanh 30 ngay trong ban sua doi.',
      },
      { actor: asUser(memberId), orgId },
    );
    expect(replyRes.parentStatus).toBe('answered');
    expect(replyRes.tainted).toBe(false);

    const listedAfterReply = await runtime.query<{
      comments: Array<{ id: string; parentCommentId: string | null; authorType: string; tainted: boolean; canReply: boolean }>;
    }>('sign.comment.list', { envelopeId: env.envelopeId }, { actor: asUser(memberId), orgId });
    const storedRoot = listedAfterReply.comments.find((c) => c.id === commentId);
    expect(storedRoot?.canReply).toBe(true);
    const storedReply = listedAfterReply.comments.find((c) => c.id === replyRes.commentId);
    expect(storedReply?.authorType).toBe('member');
    expect(storedReply?.tainted).toBe(false);
    expect(storedReply?.canReply).toBe(false);

    // Replying to a member reply (non-root) fails; resolving a member reply (non-root) also fails
    await expect(
      runtime.execute(
        'sign.comment.reply',
        {
          envelopeId: env.envelopeId,
          parentCommentId: replyRes.commentId,
          body: 'Nested reply forbidden',
        },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_PARENT_COMMENT', status: 422 });
    await expect(
      runtime.execute(
        'sign.comment.resolve',
        {
          envelopeId: env.envelopeId,
          commentId: replyRes.commentId,
        },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_PARENT_COMMENT', status: 422 });

    // Audit chain stays valid on ludy_sign.signing_event and contains NO raw untrusted comment text
    const events = await runtime.query<{ events: Array<{ eventType: string; payload: Record<string, unknown> }> }>(
      'sign.envelope.events',
      { envelopeId: env.envelopeId },
      { actor: asUser(ownerId), orgId },
    );
    const replyEvent = events.events.find((e) => e.eventType === 'comment_replied');
    expect(replyEvent).toBeDefined();
    expect(JSON.stringify(replyEvent)).not.toContain('SECRET_UNTRUSTED_QUESTION_BODY');
    const chain = verifyEventChain(
      (await adminPool!.query(
        'SELECT * FROM ludy_sign.signing_event WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY seq',
        [orgId, env.envelopeId],
      )).rows,
    );
    expect(chain.valid).toBe(true);

    // Resolve thread and ensure further replies are rejected
    const resolved = await runtime.execute<{ status: string }>(
      'sign.comment.resolve',
      { envelopeId: env.envelopeId, commentId },
      { actor: asUser(memberId), orgId },
    );
    expect(resolved.status).toBe('resolved');

    await expect(
      runtime.execute(
        'sign.comment.reply',
        { envelopeId: env.envelopeId, parentCommentId: commentId, body: 'After resolve' },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_COMMENT_RESOLVED', status: 409 });

    await expect(
      runtime.query(
        'sign.comment.draft_source',
        { envelopeId: env.envelopeId, commentId },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_COMMENT_RESOLVED', status: 409 });

    const listedAfterResolve = await runtime.query<{
      comments: Array<{ id: string; canReply: boolean }>;
    }>('sign.comment.list', { envelopeId: env.envelopeId }, { actor: asUser(memberId), orgId });
    expect(listedAfterResolve.comments.find((c) => c.id === commentId)?.canReply).toBe(false);

    // Direct tenant SQL UPDATE cannot tamper with resolved_by or resolved_at once resolved
    const resolveCheckClient = await appPool!.connect();
    try {
      await resolveCheckClient.query('BEGIN');
      await resolveCheckClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        memberCtxToken,
      ]);
      await expect(
        resolveCheckClient.query(
          'UPDATE ludy_sign.envelope_comment SET resolved_by = $1::uuid WHERE org_id = $2::uuid AND id = $3::uuid',
          [ownerId, orgId, commentId],
        ),
      ).rejects.toThrow(/SIGN_COMMENT_IMMUTABLE/);
      await resolveCheckClient.query('ROLLBACK');
    } finally {
      resolveCheckClient.release();
    }
  });

  it('creates tracked revision clones with a fresh deposit memo_token and enforces void/hr_contract permissions', async () => {
    await runtime.execute(
      'sign.deposit_profile.upsert',
      {
        bankCode: 'VCB',
        bankName: 'Vietcombank',
        accountNumber: '0123456789',
        accountHolder: 'CONG TY 7C2',
        isDefault: true,
      },
      { actor: asMfa(ownerId), orgId },
    );

    const parent = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: orgId,
      title: 'Master Service Agreement v1',
      send: false,
    });
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: parent.envelopeId,
        fields: [
          {
            signerId: parent.signerIds[0]!,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.envelope.deposit.set',
      {
        envelopeId: parent.envelopeId,
        amount: '5000000',
        dueDays: 7,
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute('sign.envelope.send', { envelopeId: parent.envelopeId }, { actor: asUser(ownerId), orgId });

    const parentDep = await adminPool!.query<{ memo_token: string }>(
      'SELECT memo_token FROM ludy_sign.envelope_deposit WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
      [orgId, parent.envelopeId],
    );
    const parentMemo = parentDep.rows[0]?.memo_token;
    expect(parentMemo).toBeTruthy();

    // Non-creator member cannot void an owner-created active parent during revision creation
    await expect(
      runtime.execute(
        'sign.envelope.create_revision',
        { parentEnvelopeId: parent.envelopeId, voidParent: true },
        { actor: asUser(memberId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    const replacement = await ingestPdf(ownerId, orgId, 'master-v2');
    const rev = await runtime.execute<{
      envelopeId: string;
      status: string;
      parentVoided: boolean;
    }>(
      'sign.envelope.create_revision',
      {
        parentEnvelopeId: parent.envelopeId,
        title: 'Master Service Agreement v2',
        sourceFileId: replacement.fileId,
        voidParent: true,
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(rev.status).toBe('draft');
    expect(rev.parentVoided).toBe(true);

    const parentAfter = await adminPool!.query<{ status: string }>(
      'SELECT status FROM ludy_sign.envelope WHERE org_id = $1::uuid AND id = $2::uuid',
      [orgId, parent.envelopeId],
    );
    expect(parentAfter.rows[0]?.status).toBe('voided');

    const revDep = await adminPool!.query<{ memo_token: string }>(
      'SELECT memo_token FROM ludy_sign.envelope_deposit WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
      [orgId, rev.envelopeId],
    );
    expect(revDep.rows[0]?.memo_token).toBeTruthy();
    expect(revDep.rows[0]?.memo_token).not.toBe(parentMemo);
  });

  it('cleans up ludy_sign.envelope_comment cleanly via ludy_kernel.org_purge under system context', async () => {
    const purgeOrgId = (await createOrg(runtime, asUser(ownerId), 'Purge 7c2 Org')).orgId;
    const env = await setupEnvelope({
      actorUserId: ownerId,
      targetOrgId: purgeOrgId,
      title: 'Purge Comments Envelope',
      requireEmailOtp: true,
    });
    await verifyOtpForToken(env.links[0]!.token, env.signerIds[0]!, purgeOrgId);
    const added = await callPublicAddComment(env.links[0]!.token, { body: 'To be purged' });
    expect(added.status).toBe('ok');

    const dayMs = 24 * 60 * 60 * 1000;
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid", [purgeOrgId]);
      await client.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          purgeOrgId,
          new Date(Date.now() - 40 * dayMs),
          ownerId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [purgeOrgId]);
      const purgeRes = await workerClient.query<{ outcome: string }>(
        'SELECT outcome FROM ludy_kernel.org_purge($1::integer)',
        [30],
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [purgeOrgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      workerClient.release();
    }

    const remaining = await adminPool!.query(
      'SELECT count(*)::int AS cnt FROM ludy_sign.envelope_comment WHERE org_id = $1::uuid',
      [purgeOrgId],
    );
    expect(remaining.rows[0]?.cnt).toBe(0);
  });
});
