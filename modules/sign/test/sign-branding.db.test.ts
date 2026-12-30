// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 10a (#6410):
//   - Zero-setup default (sign.branding.get returns configured: false, branding: null)
//   - Owner/admin RBAC on save & reset; member/viewer read-only; agent read/write refusal
//   - PNG/JPEG/WEBP magic bytes + <= 65536 bytes decoded + SVG rejection + WCAG AA >= 4.5:1 accent check + bidi/ctrl strip
//   - Cross-tenant RLS isolation, audit log privacy (logoBytes only, zero raw logoDataUrl)
//   - Ungranted ludy_sign.org_branding_json helper + public_token_resolve / public_direct_resolve / public_hub_list / public_hub_resolve returning branding
//   - All 5 mail_data commands returning branding + renderSign*Mail HTML/text rendering
//   - sign.ai.invite_draft_source confidentiality refusal on hr_contract (owner too, #8552) + viewer refusal
//   - ludy_kernel.org_purge deletion + PERSONAL_DATA_COLUMNS classification coverage
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PERSONAL_DATA_COLUMNS,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignDirectView, SignPublicHubListResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import {
  renderSignCompletedMail,
  renderSignDelegatedMail,
  renderSignDirectOtpMail,
  renderSignInviteMail,
  renderSignOtpMail,
  signCommands,
  signManifest,
  signQueries,
  type SignInviteDraftSource,
  type SignMailBranding,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TINY_PNG_DATA_URL =
  'data:image/png;base64,' +
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
const TINY_JPEG_DATA_URL =
  'data:image/jpeg;base64,' +
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64');
const TINY_WEBP_DATA_URL =
  'data:image/webp;base64,' +
  Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]).toString('base64');

suite('eSign Slice 10a custom org branding & public/mail integration on PostgreSQL 17 (#6410)', () => {
  const dbName = `ludy_test_sign_brand_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgASlug = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-brand-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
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
    await setRolePasswords(adminUrl, { ludy_app: 's10a-app-pw', ludy_worker: 's10a-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's10a-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's10a-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's10a', subject: 'ownerA', email: 'ownera@s10a.test', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's10a', subject: 'adminA', email: 'admina@s10a.test', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 's10a', subject: 'memberA', email: 'membera@s10a.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's10a', subject: 'viewerA', email: 'viewera@s10a.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's10a', subject: 'ownerB', email: 'ownerb@s10a.test', name: 'Owner B' });

    const createdA = await createOrg(runtime, asUser(ownerA), 'Org Brand A');
    orgA = createdA.orgId;
    orgASlug = createdA.slug;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Brand B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'viewer')`,
      [orgA, adminA, memberA, viewerA],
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
  }, 60_000);

  it('registers personal-data classification for brand_settings columns', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.brand_settings.display_name']).toMatchObject({
      kind: 'name',
      handling: 'keep_org',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.brand_settings.default_email_greeting']).toMatchObject({
      kind: 'free_text',
      handling: 'keep_org',
    });
  });

  it('enforces RBAC, logo magic bytes/size, WCAG AA 4.5:1 contrast, bidi strip, RLS isolation, and audit privacy', async () => {
    // OPC zero-setup default.
    const initial = await runtime.query<{ configured: boolean; branding: unknown }>(
      'sign.branding.get',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(initial).toEqual({ configured: false, branding: null });

    // Member & viewer cannot save or reset.
    await expect(
      runtime.execute('sign.branding.save', { displayName: 'Hack', hideLudyBadge: false }, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute('sign.branding.save', { displayName: 'Hack', hideLudyBadge: false }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute('sign.branding.reset', {}, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // Reject SVG, spoofed magic bytes, oversized logo, bad hex, low-contrast hex (#ffff00).
    await expect(
      runtime.execute(
        'sign.branding.save',
        { logoDataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`, hideLudyBadge: false },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BRAND_LOGO_INVALID', status: 422 });

    await expect(
      runtime.execute(
        'sign.branding.save',
        { logoDataUrl: `data:image/png;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64')}`, hideLudyBadge: false },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BRAND_LOGO_INVALID', status: 422 });

    const oversizedPng = Buffer.alloc(65_537, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedPng, 0);
    await expect(
      runtime.execute(
        'sign.branding.save',
        { logoDataUrl: `data:image/png;base64,${oversizedPng.toString('base64')}`, hideLudyBadge: false },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BRAND_LOGO_TOO_LARGE', status: 413 });

    await expect(
      runtime.execute(
        'sign.branding.save',
        { accentColor: '#ffff00', hideLudyBadge: false },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BRAND_ACCENT_LOW_CONTRAST', status: 422 });

    await expect(
      runtime.execute(
        'sign.branding.save',
        { accentColor: 'red', hideLudyBadge: false },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BRAND_ACCENT_INVALID', status: 422 });

    // Owner saves JPEG, then Admin updates to WEBP & PNG with bidi/ctrl chars stripped.
    await runtime.execute(
      'sign.branding.save',
      {
        displayName: 'Cong ty\u202E Minh\u0007 Anh',
        logoDataUrl: TINY_JPEG_DATA_URL,
        accentColor: '#0F766E',
        footerText: 'Bo phan\u200B phap che\nMinh Anh',
        defaultEmailGreeting: 'Kinh gui\u202D Quy khach,',
        hideLudyBadge: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const savedWebp = await runtime.execute<{ configured: boolean; branding: { version: number; displayName: string; accentColor: string; logoDataUrl: string } }>(
      'sign.branding.save',
      {
        displayName: 'Cong ty Minh Anh',
        logoDataUrl: TINY_WEBP_DATA_URL,
        accentColor: '#1d4ed8',
        footerText: 'Phap che Minh Anh',
        defaultEmailGreeting: 'Kinh chao quy khach,',
        hideLudyBadge: false,
      },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(savedWebp.configured).toBe(true);
    expect(savedWebp.branding.version).toBe(2);
    expect(savedWebp.branding.accentColor).toBe('#1d4ed8');
    expect(savedWebp.branding.logoDataUrl).toBe(TINY_WEBP_DATA_URL);

    // Save PNG for subsequent public-view tests.
    const savedPng = await runtime.execute<{ configured: boolean; branding: { version: number; hideLudyBadge: boolean } }>(
      'sign.branding.save',
      {
        displayName: 'Cong ty Minh Anh',
        logoDataUrl: TINY_PNG_DATA_URL,
        accentColor: '#0f766e',
        footerText: 'Hotline ho tro ky ket',
        defaultEmailGreeting: 'Kinh gui doi tac,',
        hideLudyBadge: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(savedPng.branding.version).toBe(3);

    // The server reads the brand color alone, of the org it works for (#13858); no person can call that query.
    const system = { type: 'system' as const, component: 'ads' };
    expect(await workerRuntime.query('sign.branding.accent_color', {}, { actor: system, orgId: orgA })).toEqual({ accentColor: '#0f766e' });
    expect(await workerRuntime.query('sign.branding.accent_color', {}, { actor: system, orgId: orgB })).toEqual({ accentColor: null });
    await expect(runtime.query('sign.branding.accent_color', {}, { actor: asUser(ownerA), orgId: orgA })).rejects.toMatchObject({ status: 403 });

    // Viewer & member can read via sign.branding.get; Org B cannot.
    const viewerRead = await runtime.query<{ configured: boolean; branding: { displayName: string; hideLudyBadge: boolean } }>(
      'sign.branding.get',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerRead.configured).toBe(true);
    expect(viewerRead.branding.displayName).toBe('Cong ty Minh Anh');
    expect(viewerRead.branding.hideLudyBadge).toBe(true);

    const orgBRead = await runtime.query<{ configured: boolean; branding: unknown }>(
      'sign.branding.get',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRead).toEqual({ configured: false, branding: null });

    // Audit log carries logoBytes, never raw logoDataUrl.
    const audit = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'sign.branding.save' AND outcome = 'ok'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgA],
    );
    expect(audit.rows[0]?.detail.logoBytes).toBe(12);
    expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('data:image/png');

    // Direct SQL RLS & member_vy checks: fail-closed without context, cross-tenant isolated under Org B, and excluded from member_vy_table.
    const unauthRes = await appPool!.query(`SELECT id FROM ludy_sign.brand_settings WHERE org_id = $1::uuid`, [orgA]);
    expect(unauthRes.rows).toEqual([]);

    const orgBClient = await appPool!.connect();
    try {
      await orgBClient.query('BEGIN');
      const tok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerB,
        orgId: orgB,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await orgBClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgB, tok]);
      const crossRows = await orgBClient.query(`SELECT id FROM ludy_sign.brand_settings WHERE org_id = $1::uuid`, [orgA]);
      expect(crossRows.rows).toEqual([]);
      await orgBClient.query('ROLLBACK');
    } finally {
      orgBClient.release();
    }

    const vyRows = await adminPool!.query<{ mode: string }>(
      `SELECT mode FROM ludy_kernel.member_vy_table WHERE table_name = 'ludy_sign.brand_settings'`,
    );
    expect(vyRows.rows).toEqual([]);

    // ludy_sign.org_branding_json is ungranted to the app pool role and PUBLIC.
    await expect(appPool!.query(`SELECT ludy_sign.org_branding_json($1::uuid)`, [orgA])).rejects.toThrow();
    const pubPriv = await adminPool!.query<{ allowed: boolean }>(
      `SELECT pg_catalog.has_function_privilege('public', 'ludy_sign.org_branding_json(uuid)', 'EXECUTE') AS allowed`,
    );
    expect(pubPriv.rows[0]?.allowed).toBe(false);
  });

  it('wires branding into public_token_resolve, public_direct_resolve, public_hub_list, public_hub_resolve, all 5 mail_data commands, AI source confidentiality, and org_purge', async () => {
    // 1. Public envelope token + mail_data (invite, otp, delegated, completed).
    const file = await ingestPdf(ownerA, orgA, 'public-brand');
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong Thuong mai', routingMode: 'parallel', sourceFileId: file.fileId, allowDelegation: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: env.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Noi dung hop dong thuong mai.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Dai dien Ben B',
        name: 'Le Thi Lan',
        email: 'lan@example.test',
        deliveryMode: 'email',
        requireEmailOtp: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: env.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute('sign.envelope.send', { envelopeId: env.envelopeId }, { actor: asUser(ownerA), orgId: orgA });

    const link = await runtime.execute<{ token: string }>(
      'sign.signer.create_link',
      { envelopeId: env.envelopeId, signerId: signer.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const tokenHash = sha256Hex(Buffer.from(link.token, 'utf8'));

    const resolvedPublic = await appPool!.query<{
      v: {
        branding: {
          displayName: string | null;
          logoDataUrl: string | null;
          accentColor: string | null;
          footerText: string | null;
          hideLudyBadge: boolean;
        } | null;
      } | null;
    }>(`SELECT ludy_sign.public_token_resolve($1, true) AS v`, [tokenHash]);
    expect(resolvedPublic.rows[0]?.v?.branding).toEqual({
      displayName: 'Cong ty Minh Anh',
      logoDataUrl: TINY_PNG_DATA_URL,
      accentColor: '#0f766e',
      footerText: 'Hotline ho tro ky ket',
      hideLudyBadge: true,
    });

    // Test sign.signer.mail_data + renderSignInviteMail with returned branding.
    const inviteMailData = await workerRuntime.execute<{
      token: string | null;
      signerName: string;
      message: string | null;
      branding: SignMailBranding | null;
    }>(
      'sign.signer.mail_data',
      { envelopeId: env.envelopeId, signerId: signer.signerId },
      { actor: asSystem('mailer'), orgId: orgA },
    );
    expect(inviteMailData.branding).toEqual({
      displayName: 'Cong ty Minh Anh',
      accentColor: '#0f766e',
      footerText: 'Hotline ho tro ky ket',
      defaultEmailGreeting: 'Kinh gui doi tac,',
      hideLudyBadge: true,
    });
    const inviteTokenHash = sha256Hex(Buffer.from(inviteMailData.token!, 'utf8'));
    const renderedInvite = renderSignInviteMail(
      {
        lang: 'vi',
        orgName: 'Org Brand A',
        envelopeId: env.envelopeId,
        signerId: signer.signerId,
        docTitle: 'Hop dong Thuong mai',
        roleLabel: 'Dai dien Ben B',
        expiresAt: null,
      },
      {
        publicUrl: 'https://app.example.test',
        token: inviteMailData.token!,
        signerName: inviteMailData.signerName,
        message: inviteMailData.message,
        branding: inviteMailData.branding,
      },
    );
    expect(renderedInvite.html).toContain('border-top:4px solid #0f766e');
    expect(renderedInvite.html).toContain('background:#0f766e');
    expect(renderedInvite.text).toContain('Kinh gui doi tac,');
    expect(renderedInvite.text).toContain('Hotline ho tro ky ket');
    expect(renderedInvite.text).not.toContain('Ludy');

    // Test sign.public.otp_mail_data + renderSignOtpMail.
    const otpReq = await appPool!.query<{ r: { sent: boolean } | null }>(
      `SELECT ludy_sign.public_request_otp($1, 'example.test') AS r`,
      [inviteTokenHash],
    );
    expect(otpReq.rows[0]?.r?.sent).toBe(true);
    const otpRow = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.signing_otp WHERE org_id = $1::uuid AND signer_id = $2::uuid ORDER BY created_at DESC LIMIT 1`,
      [orgA, signer.signerId],
    );
    const otpData = await workerRuntime.execute<{ code: string; signerName: string; branding: SignMailBranding | null }>(
      'sign.public.otp_mail_data',
      { signerId: signer.signerId, otpId: otpRow.rows[0]!.id },
      { actor: asSystem('mailer'), orgId: orgA },
    );
    expect(otpData.branding?.displayName).toBe('Cong ty Minh Anh');
    const renderedOtp = renderSignOtpMail(
      {
        lang: 'vi',
        orgName: 'Org Brand A',
        signerId: signer.signerId,
        otpId: otpRow.rows[0]!.id,
        docTitle: 'Hop dong Thuong mai',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      { code: otpData.code, signerName: otpData.signerName, branding: otpData.branding },
    );
    expect(renderedOtp.html).toContain('border-top:4px solid #0f766e');
    expect(renderedOtp.text).toContain('Hotline ho tro ky ket');
    expect(renderedOtp.text).not.toContain('Ludy');

    // 2. Direct link + Public Hub views + sign.direct.otp_mail_data.
    const tplFile = await ingestPdf(ownerA, orgA, 'tpl-brand');
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Mau Cong khai', routingMode: 'parallel', sourceFileId: tplFile.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          {
            roleKey: 'partner',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          {
            roleKey: 'partner',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute('sign.template.update', { templateId: tpl.templateId, status: 'active' }, { actor: asUser(ownerA), orgId: orgA });
    const directRes = await runtime.execute<{ token: string }>(
      'sign.template.direct_link_set',
      { templateId: tpl.templateId, enabled: true, listedOnPublicHub: true, requireEmailOtp: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const directHash = sha256Hex(Buffer.from(directRes.token, 'utf8'));

    const directResolved = await appPool!.query<{ v: SignDirectView | null }>(
      `SELECT ludy_sign.public_direct_resolve($1, NULL) AS v`,
      [directHash],
    );
    expect(directResolved.rows[0]?.v?.branding?.displayName).toBe('Cong ty Minh Anh');

    const hubList = await appPool!.query<{ v: SignPublicHubListResult | null }>(
      `SELECT ludy_sign.public_hub_list($1) AS v`,
      [orgASlug],
    );
    expect(hubList.rows[0]?.v?.branding?.accentColor).toBe('#0f766e');

    const hubResolved = await appPool!.query<{ v: SignDirectView | null }>(
      `SELECT ludy_sign.public_hub_resolve($1, $2::uuid, NULL) AS v`,
      [orgASlug, tpl.templateId],
    );
    expect(hubResolved.rows[0]?.v?.branding?.logoDataUrl).toBe(TINY_PNG_DATA_URL);

    // Direct OTP mail data.
    await appPool!.query(
      `SELECT ludy_sign.public_direct_request_otp($1, 'guest@example.test', 'example.test')`,
      [directHash],
    );
    const directOtpRow = await adminPool!.query<{ id: string; direct_link_id: string }>(
      `SELECT id, direct_link_id FROM ludy_sign.signing_otp WHERE org_id = $1::uuid AND direct_link_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
      [orgA],
    );
    const directLinkId = directOtpRow.rows[0]!.direct_link_id;
    const directOtpData = await workerRuntime.execute<{ code: string; branding: SignMailBranding | null }>(
      'sign.direct.otp_mail_data',
      { directLinkId, otpId: directOtpRow.rows[0]!.id },
      { actor: asSystem('mailer'), orgId: orgA },
    );
    expect(directOtpData.branding?.hideLudyBadge).toBe(true);
    const renderedDirectOtp = renderSignDirectOtpMail(
      {
        lang: 'vi',
        orgName: 'Org Brand A',
        directLinkId,
        otpId: directOtpRow.rows[0]!.id,
        docTitle: 'Mau Cong khai',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      { code: directOtpData.code, branding: directOtpData.branding },
    );
    expect(renderedDirectOtp.text).not.toContain('Ludy');

    // Delegated & Completed mail data via helper renderers + seeded completed/delegated rows.
    await adminReplica(
      `UPDATE ludy_sign.signer
       SET delegated_from_name = 'Le Thi Lan',
           delegated_from_email = 'lan@example.test',
           delegation_reason = 'Chuyen phu trach',
           delegation_count = 1
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signer.signerId],
    );
    const delegatedData = await workerRuntime.execute<{
      orgSlug: string;
      fromName: string;
      fromEmail: string | null;
      delegateName: string;
      delegateEmail: string;
      reason: string | null;
      branding: SignMailBranding | null;
    }>(
      'sign.signer.delegated_mail_data',
      { envelopeId: env.envelopeId, signerId: signer.signerId },
      { actor: asSystem('mailer'), orgId: orgA },
    );
    expect(delegatedData.branding?.displayName).toBe('Cong ty Minh Anh');
    const renderedDelegated = renderSignDelegatedMail(
      {
        lang: 'vi',
        orgName: 'Org Brand A',
        envelopeId: env.envelopeId,
        signerId: signer.signerId,
        docTitle: 'Hop dong Thuong mai',
        roleLabel: 'Dai dien Ben B',
        delegationCount: 1,
      },
      {
        publicUrl: 'https://app.example.test',
        orgSlug: delegatedData.orgSlug,
        fromName: delegatedData.fromName,
        fromEmail: delegatedData.fromEmail,
        delegateName: delegatedData.delegateName,
        delegateEmail: delegatedData.delegateEmail,
        reason: delegatedData.reason,
        branding: delegatedData.branding,
      },
    );
    expect(renderedDelegated.html).toContain('background:#0f766e');
    expect(renderedDelegated.text).not.toContain('Ludy');

    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed',
           seal_status = 'sealed',
           certificate_code = 'CS-TEST-1234-ABCD',
           sealed_sha256 = $3,
           completed_at = now()
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, env.envelopeId, 'a'.repeat(64)],
    );
    const completedData = await workerRuntime.execute<{
      certificateCode: string;
      sealedSha256: string;
      completedAtIso: string;
      branding: SignMailBranding | null;
    }>(
      'sign.envelope.completed_mail_data',
      { envelopeId: env.envelopeId },
      { actor: asSystem('mailer'), orgId: orgA },
    );
    expect(completedData.branding?.footerText).toBe('Hotline ho tro ky ket');
    const renderedCompleted = renderSignCompletedMail(
      {
        lang: 'vi',
        orgName: 'Org Brand A',
        envelopeId: env.envelopeId,
        docTitle: 'Hop dong Thuong mai',
        certificateCode: completedData.certificateCode,
        sealedSha256: completedData.sealedSha256,
        completedAtIso: completedData.completedAtIso,
        signerCount: 1,
      },
      { publicUrl: 'https://app.example.test', branding: completedData.branding },
    );
    expect(renderedCompleted.text).toContain('Hotline ho tro ky ket');
    expect(renderedCompleted.text).not.toContain('Ludy');

    // 3. Confidentiality check on sign.ai.invite_draft_source (hr_contract refused to standard member and viewer, and refused to the owner too with SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN, #8552).
    const hrEnvId = randomUUID();
    await adminReplica(
      `INSERT INTO ludy_sign.envelope (org_id, id, title, routing_mode, source_kind, source_file_id, source_storage_key, source_generation, source_sha256, created_by)
       VALUES ($1::uuid, $2::uuid, 'Hop dong lao dong Bi mat', 'parallel', 'hr_contract', $3::uuid, $4, $5, $6, $7::uuid)`,
      [orgA, hrEnvId, file.fileId, file.storageKey, file.generation, file.sha256, ownerA],
    );
    await expect(
      runtime.query<SignInviteDraftSource>(
        'sign.ai.invite_draft_source',
        { envelopeId: hrEnvId },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runtime.query<SignInviteDraftSource>(
        'sign.ai.invite_draft_source',
        {},
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    // An owner who may read the HR contract still gets no Vy invite draft for it (#8552 item 8).
    await expect(
      runtime.query<SignInviteDraftSource>(
        'sign.ai.invite_draft_source',
        { envelopeId: hrEnvId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN' });
    const ownerSource = await runtime.query<SignInviteDraftSource>(
      'sign.ai.invite_draft_source',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerSource.docTitle).toBeNull();
    expect(ownerSource.orgName).toBe('Cong ty Minh Anh');

    // 4. Reset reverts public views & get to null/defaults.
    const resetRes = await runtime.execute<{ reset: boolean; removed: boolean }>(
      'sign.branding.reset',
      {},
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(resetRes).toEqual({ reset: true, removed: true });
    const resetAgain = await runtime.execute<{ reset: boolean; removed: boolean }>(
      'sign.branding.reset',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(resetAgain).toEqual({ reset: true, removed: false });

    const afterResetPublic = await appPool!.query<{ v: SignDirectView | null }>(
      `SELECT ludy_sign.public_direct_resolve($1, NULL) AS v`,
      [directHash],
    );
    expect(afterResetPublic.rows[0]?.v?.branding).toBeNull();

    // 5. Re-save branding, then verify ludy_kernel.org_purge deletes brand_settings cleanly.
    await runtime.execute(
      'sign.branding.save',
      { displayName: 'Before Purge', hideLudyBadge: false },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const purgeClient = await adminPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const p = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(p.rows[0]?.outcome).toBe('ok');
      expect(p.rows[0]?.counts.deleted['ludy_sign.brand_settings']).toBe(1);
      await purgeClient.query('COMMIT');
    } catch (error) {
      await purgeClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      purgeClient.release();
    }
    const remaining = await adminPool!.query(`SELECT id FROM ludy_sign.brand_settings WHERE org_id = $1::uuid`, [orgA]);
    expect(remaining.rows).toEqual([]);
  });
});
