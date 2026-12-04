// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 9a (#6346): Pre-send Internal Approval Workflow:
//   - template.approvers_set & template.instantiate copying default approvers + blocking autoSend
//   - bulk.create rejection for templates with default internal approvers
//   - envelope.approval.{configure,request,decide,withdraw,reopen,list} across sequential / all / any
//   - draft mutation lock while pending/approved and send gate + approval_content_hash stale check
//   - envelope.void marking open approval steps withdrawn
//   - 6 zero-PII signing_event types, sign.today keys, and sign.notification.dispatch outbox delivery
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  SIGN_NOTIFYING_EVENTS,
  signCommands,
  signManifest,
  signQueries,
  type SignApprovalBriefSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 9a pre-send internal approval workflow on PostgreSQL 17 (#6346)', () => {
  const dbName = `ludy_test_sign_approval_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let adminA = '';
  let member1A = '';
  let member2A = '';
  let viewerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-approval-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createReadyEnvelope(actorUserId: string, tag: string) {
    const file = await ingestPdf(actorUserId, orgA, tag);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: `Hop dong ${tag}`, routingMode: 'sequential', sourceFileId: file.fileId },
      { actor: asUser(actorUserId), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: `Hop dong ${tag} gia tri 25.000.000 VND tu ngay 2026-10-01.` }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Khach Hang A',
        email: `signer-${tag}@example.test`,
      },
      { actor: asUser(actorUserId), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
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
      { actor: asUser(actorUserId), orgId: orgA },
    );
    return created.envelopeId;
  }

  async function createActiveTemplate(tag: string) {
    const file = await ingestPdf(ownerA, orgA, `tpl-${tag}`);
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: `Mau ${tag}`, routingMode: 'parallel', sourceFileId: file.fileId },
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
            roleLabel: 'Doi tac',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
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
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    return tpl.templateId;
  }

  const dispatchedOutboxIds = new Set<string>();

  async function dispatchSignOutboxForOrg() {
    const pendingEvents = await adminPool!.query<{ id: string; type: string }>(
      `SELECT id, type FROM ludy_kernel.outbox_event
       WHERE org_id = $1::uuid AND type = ANY($2::text[])
       ORDER BY created_at ASC`,
      [orgA, [...SIGN_NOTIFYING_EVENTS]],
    );
    let sent = 0;
    for (const ev of pendingEvents.rows) {
      if (dispatchedOutboxIds.has(ev.id)) continue;
      dispatchedOutboxIds.add(ev.id);
      const res = await workerRuntime.execute<{ sent: number }>(
        'sign.notification.dispatch',
        { eventId: ev.id },
        { actor: asSystem('worker-notify'), orgId: orgA },
      );
      sent += res.sent;
    }
    return sent;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's9a-app-pw', ludy_worker: 's9a-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's9a-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's9a-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's9a', subject: 'owner', email: 'owner@s9a.test', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's9a', subject: 'admin', email: 'admin@s9a.test', name: 'Admin A' });
    member1A = await upsertIdentity(appDb, { issuer: 's9a', subject: 'm1', email: 'm1@s9a.test', name: 'Member One' });
    member2A = await upsertIdentity(appDb, { issuer: 's9a', subject: 'm2', email: 'm2@s9a.test', name: 'Member Two' });
    viewerA = await upsertIdentity(appDb, { issuer: 's9a', subject: 'viewer', email: 'viewer@s9a.test', name: 'Viewer A' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org S9a')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'member'),
              ($1::uuid, $5::uuid, 'viewer')`,
      [orgA, adminA, member1A, member2A, viewerA],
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

  it('supports template default approvers, instantiate copy + autoSend block, and bulk_create rejection', async () => {
    const tplId = await createActiveTemplate('default-approvers');

    await expect(
      runtime.execute(
        'sign.template.approvers_set',
        {
          templateId: tplId,
          approvalMode: 'sequential',
          approvers: [{ userId: viewerA, stepOrder: 1 }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_INVALID_APPROVER', status: 422 });

    const setRes = await runtime.execute<{ approvers: Array<{ approverUserId: string; stepOrder: number }> }>(
      'sign.template.approvers_set',
      {
        templateId: tplId,
        approvalMode: 'sequential',
        approvers: [
          { userId: member1A, stepOrder: 1 },
          { userId: adminA, stepOrder: 2 },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(setRes.approvers).toHaveLength(2);

    await expect(
      runtime.execute(
        'sign.template.direct_link_set',
        { templateId: tplId, enabled: true },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_REQUIRED', status: 409 });

    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: tplId,
          title: 'Bulk blocked',
          deliveryMode: 'link',
          confirmedCount: 1,
          recipients: [{ name: 'Client One', email: 'client1@example.test' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_TEMPLATE_REQUIRES_APPROVAL', status: 422 });

    await expect(
      runtime.execute(
        'sign.template.instantiate',
        {
          templateId: tplId,
          title: 'AutoSend blocked',
          recipients: [{ roleKey: 'partner', name: 'Partner', email: 'partner@example.test' }],
          autoSend: true,
        },
        { actor: asUser(member2A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_REQUIRED', status: 409 });

    const inst = await runtime.execute<{ envelopeId: string }>(
      'sign.template.instantiate',
      {
        templateId: tplId,
        title: 'From Approved Template',
        recipients: [{ roleKey: 'partner', name: 'Partner', email: 'partner@example.test' }],
      },
      { actor: asUser(member2A), orgId: orgA },
    );

    const state = await runtime.query<{
      approvalStatus: string;
      approvalMode: string;
      configuredApprovers: Array<{ round: number; stepOrder: number; approverUserId: string; status: string }>;
    }>('sign.envelope.approval.list', { envelopeId: inst.envelopeId }, { actor: asUser(member2A), orgId: orgA });

    expect(state.approvalStatus).toBe('none');
    expect(state.approvalMode).toBe('sequential');
    expect(state.configuredApprovers.map((s) => ({ round: s.round, order: s.stepOrder, uid: s.approverUserId, status: s.status }))).toEqual([
      { round: 0, order: 1, uid: member1A, status: 'configured' },
      { round: 0, order: 2, uid: adminA, status: 'configured' },
    ]);

    // Cannot send directly while round=0 configured approvers exist without completing approval.
    await expect(
      runtime.execute('sign.envelope.send', { envelopeId: inst.envelopeId }, { actor: asUser(member2A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_NOT_APPROVED', status: 409 });
  });

  it('enforces sequential approval progression, draft lock, request_changes + reopen rounds, send gate, audit events, today items, and notifications', async () => {
    const envelopeId = await createReadyEnvelope(member2A, 'seq-flow');

    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId,
        approvalMode: 'sequential',
        approvers: [
          { userId: member1A, stepOrder: 1 },
          { userId: adminA, stepOrder: 2 },
        ],
      },
      { actor: asUser(member2A), orgId: orgA },
    );

    // Self-approval blocked on request.
    await expect(
      runtime.execute(
        'sign.envelope.approval.request',
        {
          envelopeId,
          approvalMode: 'sequential',
          approvers: [{ userId: member2A, stepOrder: 1 }],
        },
        { actor: asUser(member2A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_SELF_FORBIDDEN', status: 422 });

    const req1 = await runtime.execute<{ approvalStatus: string; approvalRound: number; currentRoundSteps: Array<{ status: string; approverUserId: string }> }>(
      'sign.envelope.approval.request',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(req1.approvalStatus).toBe('pending');
    expect(req1.approvalRound).toBe(1);
    expect(req1.currentRoundSteps.map((s) => ({ uid: s.approverUserId, status: s.status }))).toEqual([
      { uid: member1A, status: 'pending' },
      { uid: adminA, status: 'waiting' },
    ]);

    // Draft is locked while pending.
    await expect(
      runtime.execute('sign.envelope.update', { envelopeId, title: 'Mutated while pending' }, { actor: asUser(member2A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'ENVELOPE_APPROVAL_LOCKED', status: 409 });

    // Only active step 1 (member1A) appears in sign.today with sign.approvalWaiting; waiting step 2 (adminA) does not.
    const todayM1 = await runtime.query<{ items: Array<{ id: string; title: { key: string } }> }>(
      'sign.today',
      {},
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(todayM1.items.some((i) => i.title.key === 'sign.approvalWaiting')).toBe(true);

    const todayAdminBefore = await runtime.query<{ items: Array<{ id: string; title: { key: string } }> }>(
      'sign.today',
      {},
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(todayAdminBefore.items.some((i) => i.id === `approval-waiting:${envelopeId}`)).toBe(false);

    // Outbox notification dispatches zero free text ({ round: '1' }) to member1A only.
    expect(await dispatchSignOutboxForOrg()).toBe(1);
    const notif1 = await adminPool!.query<{ user_id: string; kind: string; detail: Record<string, unknown> }>(
      `SELECT user_id, kind, detail FROM ludy_kernel.notification
       WHERE org_id = $1::uuid AND subject_id = $2::uuid`,
      [orgA, envelopeId],
    );
    expect(notif1.rows).toEqual([
      { user_id: member1A, kind: 'sign.approval_requested', detail: { round: '1' } },
    ]);

    // Step 2 approver cannot decide before step 1 approves.
    await expect(
      runtime.execute('sign.envelope.approval.decide', { envelopeId, decision: 'approve' }, { actor: asUser(adminA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_FORBIDDEN', status: 403 });

    // request_changes without note fails.
    await expect(
      runtime.execute('sign.envelope.approval.decide', { envelopeId, decision: 'request_changes', note: '   ' }, { actor: asUser(member1A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_NOTE_REQUIRED', status: 422 });

    // Step 1 requests changes -> unlocks draft.
    const chg = await runtime.execute<{ approvalStatus: string }>(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'request_changes', note: 'Can bo sung dieu khoan phat vi pham.' },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(chg.approvalStatus).toBe('changes_requested');

    const todayRequesterChg = await runtime.query<{ items: Array<{ title: { key: string }; id: string }> }>(
      'sign.today',
      {},
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(todayRequesterChg.items.some((i) => i.id === `approval-changes:${envelopeId}` && i.title.key === 'sign.approvalChangesRequested')).toBe(true);

    // Requester edits draft after changes requested, then requests Round 2.
    await runtime.execute(
      'sign.envelope.update',
      { envelopeId, title: 'Hop dong da chinh sua sau duyet' },
      { actor: asUser(member2A), orgId: orgA },
    );

    const req2 = await runtime.execute<{ approvalRound: number }>(
      'sign.envelope.approval.request',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(req2.approvalRound).toBe(2);

    // Step 1 approves -> step 2 becomes pending.
    const d1 = await runtime.execute<{ approvalStatus: string; currentRoundSteps: Array<{ approverUserId: string; status: string }> }>(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'approve', note: 'Dong y noi dung moi.' },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(d1.approvalStatus).toBe('pending');
    expect(d1.currentRoundSteps.find((s) => s.approverUserId === adminA)?.status).toBe('pending');

    // Step 2 approves -> envelope becomes approved, locked, and appears in sign.today ready-to-send.
    const d2 = await runtime.execute<{ approvalStatus: string; approvalDecidedAt: string | null }>(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'approve' },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(d2.approvalStatus).toBe('approved');
    expect(d2.approvalDecidedAt).toBeTruthy();

    const todayReady = await runtime.query<{ items: Array<{ title: { key: string }; id: string }> }>(
      'sign.today',
      {},
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(todayReady.items.some((i) => i.id === `approval-ready:${envelopeId}` && i.title.key === 'sign.approvalReadyToSend')).toBe(true);

    // Reopen unlocks draft, then re-request round 3 and withdraw also works cleanly.
    const reopened = await runtime.execute<{ approvalStatus: string }>(
      'sign.envelope.approval.reopen',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(reopened.approvalStatus).toBe('none');

    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    const withdrawn = await runtime.execute<{ approvalStatus: string }>(
      'sign.envelope.approval.withdraw',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(withdrawn.approvalStatus).toBe('none');

    // Re-approve round 4 (via configure 'any' mode) so 1 approval settles all remaining steps as skipped -> ready to send.
    await runtime.execute(
      'sign.envelope.approval.request',
      {
        envelopeId,
        approvalMode: 'any',
        approvers: [
          { userId: member1A, stepOrder: 1 },
          { userId: adminA, stepOrder: 2 },
        ],
      },
      { actor: asUser(member2A), orgId: orgA },
    );
    const anyDone = await runtime.execute<{ approvalStatus: string; currentRoundSteps: Array<{ status: string }> }>(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'approve' },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(anyDone.approvalStatus).toBe('approved');
    expect(anyDone.currentRoundSteps.some((s) => s.status === 'skipped')).toBe(true);

    // Simulate hash staleness before send -> SIGN_APPROVAL_STALE.
    await adminPool!.query(
      'UPDATE ludy_sign.envelope SET approval_content_hash = $3 WHERE org_id = $1::uuid AND id = $2::uuid',
      [orgA, envelopeId, '0'.repeat(64)],
    );
    await expect(
      runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(member2A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_STALE', status: 409 });

    // Reopen + re-approve in 'all' mode -> fresh hash matches and send succeeds!
    // Also verify expectedRound guard rejects stale round numbers when deciding.
    await runtime.execute('sign.envelope.approval.reopen', { envelopeId }, { actor: asUser(member2A), orgId: orgA });
    await runtime.execute(
      'sign.envelope.approval.request',
      {
        envelopeId,
        approvalMode: 'all',
        approvers: [
          { userId: member1A, stepOrder: 1 },
          { userId: adminA, stepOrder: 2 },
        ],
      },
      { actor: asUser(member2A), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.envelope.approval.decide',
        { envelopeId, decision: 'approve', expectedRound: 1 },
        { actor: asUser(member1A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_STALE', status: 409 });
    await runtime.execute('sign.envelope.approval.decide', { envelopeId, decision: 'approve', expectedRound: 5 }, { actor: asUser(member1A), orgId: orgA });
    await runtime.execute('sign.envelope.approval.decide', { envelopeId, decision: 'approve', expectedRound: 5 }, { actor: asUser(adminA), orgId: orgA });

    const briefSource = await runtime.query<SignApprovalBriefSource>(
      'sign.envelope.approval_brief_source',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(briefSource.approvalStatus).toBe('approved');
    expect(briefSource.contentChangedSinceApproval).toBe(false);
    expect(briefSource.pages[0]?.text).toContain('25.000.000 VND');

    const sent = await runtime.execute<{ status: string }>(
      'sign.envelope.send',
      { envelopeId },
      { actor: asUser(member2A), orgId: orgA },
    );
    expect(sent.status).toBe('sent');

    // Audit trail contains all 6 event types with zero free-text notes/titles/emails in payload_json.
    const auditRows = await adminPool!.query<{ event_type: string; payload_json: Record<string, unknown> }>(
      `SELECT event_type, payload_json FROM ludy_sign.signing_event
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid
       ORDER BY seq ASC`,
      [orgA, envelopeId],
    );
    const seenTypes = new Set(auditRows.rows.map((r) => r.event_type));
    for (const expectedType of [
      'approval_requested',
      'approval_step_approved',
      'approval_approved',
      'approval_changes_requested',
      'approval_withdrawn',
      'approval_reopened',
    ]) {
      expect(seenTypes.has(expectedType), `missing ${expectedType}`).toBe(true);
    }
    const serialized = JSON.stringify(auditRows.rows.map((r) => r.payload_json));
    expect(serialized).not.toContain('Can bo sung dieu khoan phat vi pham');
    expect(serialized).not.toContain('Dong y noi dung moi');
    expect(serialized).not.toContain('signer-seq-flow@example.test');
  });

  it('marks open pending approval steps as withdrawn when voiding a draft envelope', async () => {
    const envId = await createReadyEnvelope(ownerA, 'void-draft');
    await runtime.execute(
      'sign.envelope.approval.request',
      {
        envelopeId: envId,
        approvalMode: 'sequential',
        approvers: [{ userId: member1A, stepOrder: 1 }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.envelope.void',
      { envelopeId: envId, reason: 'Cancel before send' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const stepStatus = await adminPool!.query<{ status: string }>(
      'SELECT status FROM ludy_sign.envelope_approval_step WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND round = 1',
      [orgA, envId],
    );
    expect(stepStatus.rows[0]?.status).toBe('withdrawn');
  });
});
