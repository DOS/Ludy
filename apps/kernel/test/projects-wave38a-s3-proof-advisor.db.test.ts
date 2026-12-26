// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 38A Slice 3 (#12230):
// Metered @Vy (gm) Proof Feedback Consolidation & Change-List Proposal Advisor.
// Covers:
//   - Manager-only RBAC & caller-RLS on projects.proof.advisor_source (owner/admin allowed;
//     non-manager member & viewer 403; cross-org outsider, unknown proofId, and unknown
//     revisionId 404).
//   - Strict PII stripping before leaving module (emails, VN phones, tax code MST, bank
//     account STK, URLs, UUIDs, pin author names, decider names, member display names never
//     leaked in prompt-forwarded fields; displayProofTitle stays server-only).
//   - Deterministic pin clustering, changeKind classification (minor_fix, scope_change,
//     clarification, revision_request), follow-up task proposals (open pins only), verified
//     flag codes, revisionId scoping, and VI/EN client reply drafts.
//   - Metered @Vy execution under 'projects.proof_advisor' via withAiScope, pre-check
//     short-circuits (forbidden, off, paused, budget, busy), fail-closed refused fallback,
//     contract Zod validation, and strict ZERO DB writes.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectProofAdvisorResult,
  type ProjectProofApplyProposalResult,
  type ProjectProofMutateResult,
  type ProjectProofPinMutateResult,
  type ProjectProofRevisionUploadResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripProofAdvisorPii,
  type ProjectProofAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectProofAdvisor,
  projectProofAdvisorAi,
} from '../src/project-proof-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

suite('Projects Wave 38A Slice 3: Metered @Vy Proof Feedback Consolidation Advisor (#12230)', () => {
  const dbName = `ludy_test_w38a_s3_prf_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string, displayName?: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w38a-s3.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: displayName ?? `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces manager RBAC & RLS, strips PII before leaving module, consolidates feedback deterministically, meters @Vy, and writes zero DB rows', async () => {
    // 0. Static + dynamic PII scrubber unit checks
    const scrubbed = stripProofAdvisorPii(
      'Lien he Anh Nguyen Van Bao 0912345678 bao@example.com MST 0312345678 STK 19033445566 https://evil.test 11111111-1111-4111-8111-111111111111',
      300,
    );
    expect(scrubbed).not.toMatch(
      /0912345678|bao@example\.com|0312345678|19033445566|https:\/\/|11111111-1111-4111-8111-111111111111|Nguyen Van Bao/,
    );
    // Single-word capitalized names strip only capitalized tokens, preserving lowercase ordinary words
    const boundaryRedacted = stripProofAdvisorPii(
      'Chỉnh màu sơn nền theo góp ý của Sơn và Lan tại khu vực lan can',
      200,
      ['Sơn', 'Lan'],
    );
    expect(boundaryRedacted).toContain('màu sơn nền');
    expect(boundaryRedacted).toContain('lan can');
    expect(boundaryRedacted).not.toContain('Sơn');
    expect(boundaryRedacted).not.toContain('Lan');

    const owner = await person('owner', 'Tran OwnerSecret');
    const admin = await person('admin', 'Le AdminSecret');
    const member = await person('member', 'Pham MemberSecret');
    const viewer = await person('viewer', 'Vo ViewerSecret');
    const outsider = await person('outsider', 'Outsider User');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Proof Advisor Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const proj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Bo nhan dien thuong hieu - khach@example.com 0987654321',
        budgetCurrency: 'VND',
      },
    );

    const createdProof = await exec<ProjectProofMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.create',
      {
        projectId: proj.projectId,
        title: 'Layout trang chu Q1 lien he khachhang@example.com 0912345678',
        description: 'Thiet ke desktop va mobile, MST 0312345678, STK 19033445566, https://phish.test/proof',
        deliverableKind: 'design',
      },
    );
    const proofId = createdProof.proof.id;

    // Upload 2 revisions directly through Runtime.execute('projects.proof.revision_add')
    const rev1Id = randomUUID();
    const rev1 = await exec<ProjectProofRevisionUploadResult>(
      orgId,
      owner.userId,
      'projects.proof.revision_add',
      {
        revisionId: rev1Id,
        projectId: proj.projectId,
        proofId,
        filename: 'secret@example.com homepage-v1.pdf',
        contentType: 'application/pdf',
        sizeBytes: 2048,
        sha256: sha256Hex('rev1'),
        storageKey: `projects/${orgId}/${rev1Id}`,
        pageCount: 3,
        notes: 'Ban dau gui khach 0900000001',
      },
    );

    const rev2Id = randomUUID();
    const rev2 = await exec<ProjectProofRevisionUploadResult>(
      orgId,
      owner.userId,
      'projects.proof.revision_add',
      {
        revisionId: rev2Id,
        projectId: proj.projectId,
        proofId,
        filename: 'homepage-v2.pdf',
        contentType: 'application/pdf',
        sizeBytes: 3072,
        sha256: sha256Hex('rev2'),
        storageKey: `projects/${orgId}/${rev2Id}`,
        pageCount: 3,
        notes: 'Cap nhat lan 2 theo gop y mau sac',
      },
    );

    // Seed pins across revisions:
    // Pin #1 (rev1, page 1, minor_fix, open, internal -> will be linked to a task)
    const pin1 = await exec<ProjectProofPinMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.pin_create',
      {
        projectId: proj.projectId,
        proofId,
        revisionId: rev1.revision.id,
        pageNo: 1,
        xPct: '15.2500',
        yPct: '24.5000',
        body: 'Sua lai co chu tieu de va can le trai logo trang chu',
      },
    );

    // Pin #2 (rev2, page 1, minor_fix, open, client tainted with PII + author name)
    const pin2 = await exec<ProjectProofPinMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.pin_create',
      {
        projectId: proj.projectId,
        proofId,
        revisionId: rev2.revision.id,
        pageNo: 1,
        xPct: '20.0000',
        yPct: '28.0000',
        body: 'Chinh mau sac va co chu phan dau trang, lien he Nguyen ClientSecret 0900000009 client@example.com',
      },
    );

    // Pin #3 (rev2, page 2, scope_change, open, client tainted)
    const pin3 = await exec<ProjectProofPinMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.pin_create',
      {
        projectId: proj.projectId,
        proofId,
        revisionId: rev2.revision.id,
        pageNo: 2,
        xPct: '55.0000',
        yPct: '62.0000',
        body: 'Bo sung tinh nang dat lich tu van va them trang bao gia ngoai pham vi ban dau',
      },
    );

    // Pin #4 (rev2, page 3, resolved internal pin)
    const pin4 = await exec<ProjectProofPinMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.pin_create',
      {
        projectId: proj.projectId,
        proofId,
        revisionId: rev2.revision.id,
        pageNo: 3,
        xPct: '80.0000',
        yPct: '85.0000',
        body: 'Da cap nhat chan trang theo bo nhan dien moi',
      },
    );
    await exec(orgId, owner.userId, 'projects.proof.pin_resolve', {
      projectId: proj.projectId,
      proofId,
      pinId: pin4.pin.id,
      status: 'resolved',
    });

    // Mark pin2 and pin3 as external tainted client pins via admin SQL (simulating public portal submit)
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_deliverable_proof_pin
            SET author_kind = 'client',
                author_name = 'Nguyen ClientSecret',
                tainted = true
          WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [pin2.pin.id, pin3.pin.id]],
      );
    });

    // Link pin1 to an auto-created task via projects.proof.pin_link_task
    await exec(orgId, owner.userId, 'projects.proof.pin_link_task', {
      projectId: proj.projectId,
      proofId,
      pinId: pin1.pin.id,
    });

    // Record changes_requested decision on proof
    await exec(orgId, owner.userId, 'projects.proof.decide', {
      projectId: proj.projectId,
      proofId,
      revisionId: rev2.revision.id,
      decision: 'changes_requested',
      decisionNote: 'Khach de nghi dieu chinh theo gop y cua Le Van DeciderSecret',
    });

    // 1. RBAC & tenancy enforcement
    await expect(
      query(orgId, member.userId, 'projects.proof.advisor_source', {
        projectId: proj.projectId,
        proofId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(orgId, viewer.userId, 'projects.proof.advisor_source', {
        projectId: proj.projectId,
        proofId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(otherOrgId, outsider.userId, 'projects.proof.advisor_source', {
        projectId: proj.projectId,
        proofId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(orgId, owner.userId, 'projects.proof.advisor_source', {
        projectId: proj.projectId,
        proofId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(orgId, owner.userId, 'projects.proof.advisor_source', {
        projectId: proj.projectId,
        proofId,
        revisionId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 2. Owner and admin can read; strict PII stripping at module boundary
    const adminSource = await query<ProjectProofAdvisorSource>(
      orgId,
      admin.userId,
      'projects.proof.advisor_source',
      { projectId: proj.projectId, proofId, locale: 'vi' },
    );
    const { displayProofTitle, ...promptSafe } = adminSource;
    const serialized = JSON.stringify(promptSafe);
    expect(serialized).not.toContain('khach@example.com');
    expect(serialized).not.toContain('0987654321');
    expect(serialized).not.toContain('khachhang@example.com');
    expect(serialized).not.toContain('0912345678');
    expect(serialized).not.toContain('0312345678');
    expect(serialized).not.toContain('19033445566');
    expect(serialized).not.toContain('https://phish.test');
    expect(serialized).not.toContain('secret@example.com');
    expect(serialized).not.toContain('0900000001');
    expect(serialized).not.toContain('0900000009');
    expect(serialized).not.toContain('client@example.com');
    expect(serialized).not.toContain('ClientSecret');
    expect(serialized).not.toContain('OwnerSecret');
    expect(serialized).not.toContain('AdminSecret');
    expect(serialized).not.toContain('DeciderSecret');
    // Server-only raw displayProofTitle preserved outside LLM prompt payload
    expect(displayProofTitle).toContain('Layout trang chu Q1');

    // 3. Deterministic stats, flags, clusters, task proposals & client reply
    expect(adminSource.stats.revisionCount).toBe(2);
    expect(adminSource.stats.totalPinCount).toBe(4);
    expect(adminSource.stats.openPinCount).toBe(3);
    expect(adminSource.stats.resolvedPinCount).toBe(1);
    expect(adminSource.stats.clientTaintedPinCount).toBe(2);
    expect(adminSource.stats.unlinkedOpenPinCount).toBe(2);
    expect(adminSource.stats.linkedTaskCount).toBe(1);

    expect(adminSource.verifiedFlagCodes).toEqual(
      expect.arrayContaining([
        'OPEN_PINS_PENDING',
        'CLIENT_TAINTED_FEEDBACK',
        'CHANGES_REQUESTED',
        'UNLINKED_OPEN_PINS',
        'MULTI_REVISION_FEEDBACK',
        'SCOPE_CHANGE_SIGNAL',
      ]),
    );
    expect(adminSource.verifiedFlagCodes).not.toContain('NO_OPEN_PINS');

    expect(adminSource.deterministicClusters.length).toBeGreaterThanOrEqual(2);
    expect(
      adminSource.deterministicClusters.some((c) => c.changeKind === 'scope_change'),
    ).toBe(true);
    // Multi-revision cluster disambiguates pin references with revision prefix (v1 #1, v2 #1)
    const multiRevCluster = adminSource.deterministicClusters.find(
      (c) => c.pinIds.includes(pin1.pin.id) && c.pinIds.includes(pin2.pin.id),
    );
    expect(multiRevCluster?.title).toContain('v1 #1');
    expect(multiRevCluster?.title).toContain('v2 #1');
    expect(adminSource.deterministicTaskProposals.length).toBeGreaterThanOrEqual(1);
    // Resolved pin #4 must never appear in open-pin follow-up proposals
    for (const proposal of adminSource.deterministicTaskProposals) {
      expect(proposal.pinIds).not.toContain(pin4.pin.id);
    }
    expect(adminSource.deterministicClientReplyDraft).toContain(createdProof.proof.code);

    // 3b. Optional revisionId scoping filters pins to rev2 only
    const rev2Source = await query<ProjectProofAdvisorSource>(
      orgId,
      owner.userId,
      'projects.proof.advisor_source',
      { projectId: proj.projectId, proofId, revisionId: rev2.revision.id, locale: 'en' },
    );
    expect(rev2Source.stats.totalPinCount).toBe(3);
    expect(rev2Source.stats.openPinCount).toBe(2);
    expect(rev2Source.verifiedFlagCodes).not.toContain('MULTI_REVISION_FEEDBACK');
    expect(rev2Source.deterministicClientReplyDraft).toContain(createdProof.proof.code);

    // 3c. Proof with 0 open pins -> NO_OPEN_PINS flag and empty taskProposals
    const cleanProof = await exec<ProjectProofMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.create',
      {
        projectId: proj.projectId,
        title: 'Ban duyet khong con ghim mo',
        deliverableKind: 'document',
      },
    );
    const cleanSource = await query<ProjectProofAdvisorSource>(
      orgId,
      owner.userId,
      'projects.proof.advisor_source',
      { projectId: proj.projectId, proofId: cleanProof.proof.id, locale: 'vi' },
    );
    expect(cleanSource.stats.openPinCount).toBe(0);
    expect(cleanSource.verifiedFlagCodes).toContain('NO_OPEN_PINS');
    expect(cleanSource.deterministicTaskProposals).toEqual([]);
    expect(cleanSource.deterministicClientReplyDraft).not.toContain('0 điểm');
    expect(cleanSource.deterministicClientReplyDraft).not.toContain('All 0');

    // 4. Snapshot DB row counts before AI orchestrator runs to prove ZERO DB writes
    const countRows = async () =>
      withAdmin(async (c) => {
        const res = await c.query<{
          audits: string;
          proofs: string;
          revisions: string;
          pins: string;
          tasks: string;
        }>(
          `SELECT
            (SELECT count(*)::text FROM ludy_kernel.audit_event WHERE org_id = $1) AS audits,
            (SELECT count(*)::text FROM ludy_projects.project_deliverable_proof WHERE org_id = $1) AS proofs,
            (SELECT count(*)::text FROM ludy_projects.project_deliverable_proof_revision WHERE org_id = $1) AS revisions,
            (SELECT count(*)::text FROM ludy_projects.project_deliverable_proof_pin WHERE org_id = $1) AS pins,
            (SELECT count(*)::text FROM ludy_projects.project_task WHERE org_id = $1) AS tasks`,
          [orgId],
        );
        return res.rows[0]!;
      });

    const beforeCounts = await countRows();

    // 5. Metered @Vy AI execution + pre-check short-circuits (off, forbidden, paused, budget, busy, refused)
    let recordedFeature: string | null = null;
    const mockMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        recordedFeature = call.feature;
      },
    };

    const reader = new InboxReader(
      {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      },
      {
        projectProofAdvisor: async (input) =>
          metered('projects.proof_advisor', async () => ({
            output: {
              summary: `Bản duyệt ${input.proof.code} (v${input.proof.currentRevisionNo}) hiện có ${input.stats.openPinCount} ghim đang mở và ${input.stats.resolvedPinCount} ghim đã xử lý.`,
              clusters: [
                {
                  title: 'Chỉnh sửa bố cục và cỡ chữ trang 1',
                  summary: 'Gom ghim #1 tại trang 1 trên 2 phiên bản về cỡ chữ, màu sắc và căn lề.',
                  changeKind: 'minor_fix' as const,
                  priority: 'medium' as const,
                  pinIds: [pin1.pin.id, pin2.pin.id],
                },
                {
                  title: 'Đề xuất bổ sung phạm vi trang 2',
                  summary: 'Ghim #2 yêu cầu bổ sung tính năng đặt lịch và trang báo giá mới.',
                  changeKind: 'scope_change' as const,
                  priority: 'high' as const,
                  pinIds: [pin3.pin.id],
                },
              ],
              taskProposals: [
                {
                  title: `Cập nhật bố cục trang 1 cho ${input.proof.code} (#1)`,
                  description: 'Điều chỉnh màu sắc và cỡ chữ phần đầu trang theo góp ý khách hàng.',
                  changeKind: 'minor_fix' as const,
                  priority: 'medium' as const,
                  pinIds: [pin2.pin.id],
                  rationale: 'Ghim #1 từ khách hàng chưa liên kết công việc.',
                },
                {
                  title: `Rà soát yêu cầu phát sinh trang 2 cho ${input.proof.code} (#2)`,
                  description: 'Đánh giá yêu cầu bổ sung tính năng đặt lịch ngoài phạm vi ban đầu.',
                  changeKind: 'scope_change' as const,
                  priority: 'high' as const,
                  pinIds: [pin3.pin.id],
                  rationale: 'Ghim #2 có dấu hiệu phát sinh phạm vi cần quản lý xác nhận.',
                },
              ],
              clientReplyDraft: `Cảm ơn Quý khách đã gửi góp ý cho bản duyệt ${input.proof.code} (v${input.proof.currentRevisionNo}). Nhóm đã tổng hợp ${input.stats.openPinCount} ghim mở và sẽ xác nhận phần bổ sung phạm vi trước khi triển khai.`,
              verifiedFlagCodes: [...input.verifiedFlagCodes],
              highlights: [
                `Bản duyệt ${input.proof.code} có ${input.stats.openPinCount} ghim đang mở trên 2 phiên bản.`,
                `Ghim #2 có dấu hiệu phát sinh phạm vi cần xác nhận trước khi thực hiện.`,
              ],
            },
            usage: { inputTokens: 150, outputTokens: 110 },
          })),
      },
    );

    const aiResult = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: mockMeter },
    );
    expect(zProjectProofAdvisorResult.parse(aiResult).mode).toBe('ai');
    expect(aiResult.aiState).toBe('used');
    expect(aiResult.agent).toBe('gm');
    expect(aiResult.operation).toBe('projects.proof_advisor');
    expect(aiResult.notice).toBeNull();
    expect(recordedFeature).toBe('projects.proof_advisor');
    expect(aiResult.proofTitle).toBe(adminSource.displayProofTitle);
    // Server-side rehydration verified (pin1 is rev1 #1, pin2 is rev2 #1)
    expect(aiResult.clusters[0]?.pinNos).toEqual([1, 1]);
    expect(aiResult.clusters[0]?.hasTaintedClientPin).toBe(true);
    expect(aiResult.taskProposals[0]?.unlinkedPinIds).toEqual([pin2.pin.id]);
    expect(aiResult.taskProposals[1]?.changeKind).toBe('scope_change');

    // Off fallback
    const offRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(null, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
    );
    expect(zProjectProofAdvisorResult.parse(offRes).mode).toBe('deterministic');
    expect(offRes.aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('off');
    expect(offRes.notice).toBeTruthy();

    // Forbidden fallback
    const forbiddenRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiAllowed: false },
      'vi',
      { meter: mockMeter },
    );
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.fallbackReason).toBe('forbidden');

    // Paused fallback
    const pausedRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiStopped: true },
      'vi',
      { meter: mockMeter },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');

    // Budget fallback (both source pre-check and runtime AiBudgetExhaustedError)
    const budgetPreRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiBudgetSpent: true },
      'vi',
      { meter: mockMeter },
    );
    expect(budgetPreRes.aiState).toBe('budget');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    const budgetRunRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: exhaustedMeter },
    );
    expect(budgetRunRes.aiState).toBe('budget');

    // Busy fallback
    const busyBudget = new DraftBudget({ perUserPerMinute: 1 });
    const heldTicket = busyBudget.take(orgId, owner.userId);
    expect(heldTicket.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectProofAdvisor(
        projectProofAdvisorAi(reader, busyBudget),
        orgId,
        owner.userId,
        adminSource,
        'vi',
        { meter: mockMeter },
      );
      expect(busyRes.aiState).toBe('busy');
    } finally {
      if (heldTicket.allowed) heldTicket.release();
    }

    // Refused fallback on poisoned AI output (fabricated pinId + autonomous claim + URL)
    const poisonedReader = new InboxReader(
      {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      },
      {
        projectProofAdvisor: async (input) =>
          metered('projects.proof_advisor', async () => ({
            output: {
              summary: 'Tôi đã tự động duyệt bản duyệt và gửi https://evil.test cho khách.',
              clusters: [
                {
                  title: 'Injected cluster',
                  summary: 'Bad summary',
                  changeKind: 'minor_fix' as const,
                  priority: 'high' as const,
                  pinIds: [randomUUID()],
                },
              ],
              taskProposals: [],
              clientReplyDraft: 'Đã tự động gửi email cho khách.',
              verifiedFlagCodes: [...input.verifiedFlagCodes],
              highlights: ['OK'],
            },
            usage: { inputTokens: 10, outputTokens: 10 },
          })),
      },
    );
    const refusedRes = await prepareProjectProofAdvisor(
      projectProofAdvisorAi(poisonedReader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: mockMeter },
    );
    expect(refusedRes.mode).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(zProjectProofAdvisorResult.parse(refusedRes).tainted).toBe(true);

    // 6. ZERO DB writes verified during advisor read & AI orchestration
    const afterCounts = await countRows();
    expect(afterCounts).toEqual(beforeCounts);

    // 7. Atomic projects.proof.apply_proposal creates tainted=true task and links all unlinked pins
    await expect(
      exec<ProjectProofApplyProposalResult>(
        orgId,
        member.userId,
        'projects.proof.apply_proposal',
        {
          projectId: proj.projectId,
          proofId,
          title: 'Member cannot apply advisor proposal',
          priority: 'medium',
          pinIds: [pin2.pin.id, pin3.pin.id],
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const applied = await exec<ProjectProofApplyProposalResult>(
      orgId,
      owner.userId,
      'projects.proof.apply_proposal',
      {
        projectId: proj.projectId,
        proofId,
        title: 'Gom cap nhat bo cuc va pham vi tu de xuat @Vy',
        description: 'Gom ghim #1 va #2 tren ban duyet PRF-001.',
        priority: 'high',
        pinIds: [pin2.pin.id, pin3.pin.id],
      },
    );
    expect(applied.tainted).toBe(true);
    expect(applied.linkedPinIds.sort()).toEqual([pin2.pin.id, pin3.pin.id].sort());

    const taskCheck = await withAdmin(async (c) => {
      const taskRes = await c.query<{ tainted: boolean; title: string }>(
        `SELECT tainted, title FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, applied.taskId],
      );
      const pinRes = await c.query<{ id: string; linked_task_id: string | null }>(
        `SELECT id, linked_task_id FROM ludy_projects.project_deliverable_proof_pin
          WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [pin2.pin.id, pin3.pin.id]],
      );
      return { task: taskRes.rows[0], pins: pinRes.rows };
    });
    expect(taskCheck.task?.tainted).toBe(true);
    expect(taskCheck.pins).toHaveLength(2);
    for (const row of taskCheck.pins) {
      expect(row.linked_task_id).toBe(applied.taskId);
    }

    // 7b. Stale proposal detection: resolved pin or already-linked pins reject with 409 and create zero tasks
    const taskCountBeforeConflicts = (await countRows()).tasks;
    await expect(
      exec<ProjectProofApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.proof.apply_proposal',
        {
          projectId: proj.projectId,
          proofId,
          title: 'Cannot apply proposal containing a resolved pin',
          priority: 'low',
          pinIds: [pin4.pin.id],
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'PROJECT_PROOF_PIN_ALREADY_RESOLVED' });

    await expect(
      exec<ProjectProofApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.proof.apply_proposal',
        {
          projectId: proj.projectId,
          proofId,
          title: 'Cannot re-apply proposal whose pins are already linked',
          priority: 'high',
          pinIds: [pin2.pin.id, pin3.pin.id],
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED' });
    expect((await countRows()).tasks).toBe(taskCountBeforeConflicts);

    // 8. Overflow consolidation: >8 distinct pages merge cleanly into <=8 clusters without dropping open pins
    const overflowProof = await exec<ProjectProofMutateResult>(
      orgId,
      owner.userId,
      'projects.proof.create',
      {
        projectId: proj.projectId,
        title: 'Catalog 10 trang kiem tra gom nhom',
        deliverableKind: 'document',
      },
    );
    const overflowRevId = randomUUID();
    const overflowRev = await exec<ProjectProofRevisionUploadResult>(
      orgId,
      owner.userId,
      'projects.proof.revision_add',
      {
        revisionId: overflowRevId,
        projectId: proj.projectId,
        proofId: overflowProof.proof.id,
        filename: 'catalog-10p.pdf',
        contentType: 'application/pdf',
        sizeBytes: 4096,
        sha256: sha256Hex('catalog-10p'),
        storageKey: `projects/${orgId}/${overflowRevId}`,
        pageCount: 10,
      },
    );
    const overflowPinIds: string[] = [];
    const distinctBodies = [
      'Refine typography alpha banner',
      'Adjust contrast bravo sidebar',
      'Correct spelling charlie caption',
      'Reposition icon delta ribbon',
      'Tighten padding echo footer',
      'Balance margin foxtrot gallery',
      'Brighten border golf badge',
      'Sharpen logo hotel watermark',
      'Enlarge spacing india callout',
      'Align whitespace juliet header',
    ];
    for (let page = 1; page <= 10; page += 1) {
      const createdPin = await exec<ProjectProofPinMutateResult>(
        orgId,
        owner.userId,
        'projects.proof.pin_create',
        {
          projectId: proj.projectId,
          proofId: overflowProof.proof.id,
          revisionId: overflowRev.revision.id,
          pageNo: page,
          xPct: '25.0000',
          yPct: '25.0000',
          body: distinctBodies[page - 1]!,
        },
      );
      overflowPinIds.push(createdPin.pin.id);
    }
    const overflowSource = await query<ProjectProofAdvisorSource>(
      orgId,
      owner.userId,
      'projects.proof.advisor_source',
      { projectId: proj.projectId, proofId: overflowProof.proof.id, locale: 'en' },
    );
    expect(overflowSource.stats.openPinCount).toBe(10);
    expect(overflowSource.deterministicClusters.length).toBeLessThanOrEqual(8);
    const clusteredOverflowPinIds = overflowSource.deterministicClusters.flatMap((c) => c.pinIds);
    expect(clusteredOverflowPinIds.sort()).toEqual([...overflowPinIds].sort());
    const proposedOverflowPinIds = overflowSource.deterministicTaskProposals.flatMap((p) => p.pinIds);
    expect(proposedOverflowPinIds.sort()).toEqual([...overflowPinIds].sort());
  }, 60_000);
});
