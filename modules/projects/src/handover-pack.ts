// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31C Slice 1 (#10093): Client Handover Pack & Internal Project Retrospective.
// 100% deterministic aggregator (works with AI off), manager approval gate before Client Portal publish,
// strict redaction of internal labor cost/margin for non-managers and Client Portal payloads,
// and 1-click Lessons Learned save to org Wiki/SOP via notes.note.create + notes.link.add.
import { sql } from 'kysely';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  PROJECT_HANDOVER_PACK_WIKI_TAG,
  PROJECT_PORTAL_UPDATES_MAX,
  PROJECT_PORTAL_UPDATE_BODY_MAX,
  PROJECT_PORTAL_UPDATE_TITLE_MAX,
  auditValue,
  tableWrite,
  zProjectHandoverPackApproveInput,
  zProjectHandoverPackEsignStatusInput,
  zProjectHandoverPackGenerateDraftInput,
  zProjectHandoverPackGetInput,
  zProjectHandoverPackLinkEsignInput,
  zProjectHandoverPackListInput,
  zProjectHandoverPackPublishToPortalInput,
  zProjectHandoverPackSaveRetroToWikiInput,
  zProjectHandoverPackSnapshot,
  zProjectHandoverPackSyncEsignInput,
  zProjectHandoverPackUpdateInput,
  zProjectHandoverPackVyDraftClientSummaryInput,
  zProjectHandoverPackVyDraftRetrospectiveInput,
  type ProjectHandoverPack,
  type ProjectHandoverPackEsignStatusResult,
  type ProjectHandoverPackKind,
  type ProjectHandoverPackLinkEsignResult,
  type ProjectHandoverPackListResult,
  type ProjectHandoverPackMutateResult,
  type ProjectHandoverPackPublishToPortalResult,
  type ProjectHandoverPackSaveRetroToWikiResult,
  type ProjectHandoverPackSnapshot,
  type ProjectHandoverPackStatus,
  type ProjectHandoverPackSyncEsignResult,
  type ProjectHandoverRetroActionItem,
  type ProjectHandoverRetroActionItemInput,
  type ProjectHandoverSnapshotDeliverable,
  type ProjectHandoverSnapshotEsign,
  type ProjectHandoverSnapshotMilestone,
  type ProjectHandoverSnapshotPortal,
  type ProjectHandoverSnapshotRetainer,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { projectsManifest } from './manifest.ts';
import { loadProjectMilestones } from './milestones.ts';
import { buildProjectRetainerStatus } from './retainer.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { loadProjectHandoverSnagsSnapshot } from './snags-warranty.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  loadProjectBudgetSummary,
  loadProjectMarginSummary,
  memberProfilesMap,
  ownerDisplayName,
  userOf,
  type MemberProfile,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const HANDOVER_PACK_COLS = TABLES.ludy_projects.project_handover_pack;
const PORTAL_UPDATE_COLS = TABLES.ludy_projects.portal_update;

const HANDOVER_PACK_SELECT_COLUMNS = [
  'id',
  'project_id',
  'kind',
  'status',
  'snapshot_json',
  'client_summary_md',
  'retro_what_went_well',
  'retro_what_to_improve',
  'retro_action_items',
  'saved_wiki_note_id',
  'portal_update_id',
  'approved_by',
  'approved_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

interface HandoverPackRow {
  id: string;
  project_id: string;
  kind: ProjectHandoverPackKind;
  status: ProjectHandoverPackStatus;
  snapshot_json: unknown;
  client_summary_md: string;
  retro_what_went_well: string;
  retro_what_to_improve: string;
  retro_action_items: unknown;
  saved_wiki_note_id: string | null;
  portal_update_id: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });
const packNotFound = () => new DomainError('HANDOVER_PACK_NOT_FOUND', 404, 'Không tìm thấy gói bàn giao dự án này');

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function minutesToHoursDecimalString(minutes: number): string {
  return new Decimal(minutes).div(60).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function normalizeActionItems(
  items: readonly ProjectHandoverRetroActionItemInput[],
): ProjectHandoverRetroActionItem[] {
  return items.map((item) => ({
    title: item.title.trim(),
    owner: item.owner !== undefined && item.owner !== null && item.owner.trim() !== '' ? item.owner.trim() : null,
    dueOn: item.dueOn ?? null,
    createSop: Boolean(item.createSop),
  }));
}

function parseStoredActionItems(raw: unknown): ProjectHandoverRetroActionItem[] {
  if (!Array.isArray(raw)) return [];
  const parsed: ProjectHandoverRetroActionItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.title !== 'string' || rec.title.trim() === '') continue;
    parsed.push({
      title: rec.title.trim(),
      owner: typeof rec.owner === 'string' && rec.owner.trim() !== '' ? rec.owner.trim() : null,
      dueOn: typeof rec.dueOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.dueOn) ? rec.dueOn : null,
      createSop: Boolean(rec.createSop),
    });
  }
  return parsed;
}

function parseSnapshot(
  raw: unknown,
  row: Pick<HandoverPackRow, 'project_id' | 'kind' | 'created_at'>,
  isManager: boolean,
): ProjectHandoverPackSnapshot {
  const checked = zProjectHandoverPackSnapshot.safeParse(raw);
  if (checked.success) {
    // Strictly redact internal labor cost/margin for non-managers on every read.
    return isManager
      ? checked.data
      : {
          ...checked.data,
          internalMargin: null,
        };
  }
  return {
    generatedAt: toIso(row.created_at),
    kind: row.kind,
    project: {
      id: row.project_id,
      name: '',
      status: 'active',
      billingMode: null,
      startOn: null,
      targetOn: null,
    },
    hours: {
      totalLoggedHours: '0.00',
      billableHours: '0.00',
      nonBillableHours: '0.00',
      budgetHours: null,
      hoursRemaining: null,
      hoursUtilizationPct: null,
    },
    budget: null,
    retainer: null,
    milestones: [],
    portal: {
      activeLinkId: null,
      activeLinkLabel: null,
      deliverableCount: 0,
      approvalRequiredCount: 0,
      approvedDeliverableCount: 0,
      changesRequestedCount: 0,
      deliverables: [],
    },
    internalMargin: null,
  };
}

function toHandoverPackView(
  row: HandoverPackRow,
  profiles: ReadonlyMap<string, MemberProfile>,
  isManager: boolean,
  readableWikiNoteIds: ReadonlySet<string>,
): ProjectHandoverPack {
  const savedWikiNoteId =
    row.saved_wiki_note_id !== null && readableWikiNoteIds.has(row.saved_wiki_note_id)
      ? row.saved_wiki_note_id
      : null;
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    status: row.status,
    snapshot: parseSnapshot(row.snapshot_json, row, isManager),
    clientSummaryMd: row.client_summary_md,
    retroWhatWentWell: row.retro_what_went_well,
    retroWhatToImprove: row.retro_what_to_improve,
    retroActionItems: parseStoredActionItems(row.retro_action_items),
    savedWikiNoteId,
    portalUpdateId: row.portal_update_id,
    approvedBy: row.approved_by,
    approvedByName: ownerDisplayName(profiles, row.approved_by),
    approvedAt: toIsoOrNull(row.approved_at),
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function isNotesModuleActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('notes')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('notes'))) return false;
  return true;
}

const SAFE_CERTIFICATE_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES = new Set(['declined', 'voided', 'expired']);

interface SignEnvelopeLookupSigner {
  signerRole?: string | null;
  status?: string | null;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    status: string;
    sourceKind: string | null;
    sourceId: string | null;
    sealStatus: string | null;
    certificateCode: string | null;
    completedAt: string | null;
    declinedAt: string | null;
    voidedAt: string | null;
    expiredAt: string | null;
  };
  signers?: SignEnvelopeLookupSigner[];
}

async function isSignModuleActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('sign')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('sign'))) return false;
  return true;
}

function extractSafeCertificateCode(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  return SAFE_CERTIFICATE_CODE_RE.test(trimmed) ? trimmed : null;
}

function toCertificateVerifyPath(cert: string | null): string | null {
  return cert ? `/-/sign/verify#code=${cert}` : null;
}

function countNonCcSigners(signers: readonly SignEnvelopeLookupSigner[] | undefined): {
  signedCount: number;
  totalSigners: number;
} {
  if (!signers || signers.length === 0) return { signedCount: 0, totalSigners: 0 };
  let totalSigners = 0;
  let signedCount = 0;
  for (const signer of signers) {
    if (signer.signerRole === 'cc') continue;
    totalSigners += 1;
    if (signer.status === 'signed') signedCount += 1;
  }
  return { signedCount, totalSigners };
}

// Mask saved_wiki_note_id whenever the caller cannot read the referenced note under notes RLS
// (e.g. a private note created by another project member, a trashed/deleted note, or Notes disabled).
async function loadReadableWikiNoteIds(
  ctx: Pick<QueryContext, 'query' | 'installed' | 'appEnabled'>,
  rows: readonly Pick<HandoverPackRow, 'saved_wiki_note_id'>[],
): Promise<ReadonlySet<string>> {
  const noteIds = [
    ...new Set(rows.map((r) => r.saved_wiki_note_id).filter((id): id is string => id !== null)),
  ];
  if (noteIds.length === 0) return new Set();
  if (!(await isNotesModuleActive(ctx))) return new Set();
  const readable = new Set<string>();
  for (const noteId of noteIds) {
    try {
      const lookup = await ctx.query<{ id: string }>('notes.note.get', { noteId });
      if (lookup.status === 'ok') readable.add(noteId);
    } catch (err) {
      if (
        !(err instanceof DomainError) ||
        (err.code !== 'NOTE_NOT_FOUND' && err.code !== 'FORBIDDEN' && err.code !== 'MODULE_OFF')
      ) {
        throw err;
      }
    }
  }
  return readable;
}

async function loadProjectLoggedTimeTotals(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<{ totalMinutes: number; billableMinutes: number; nonBillableMinutes: number; invoicedAmount: string }> {
  const { rows } = await sql<{
    total_minutes: number;
    billable_minutes: number;
    non_billable_minutes: number;
    invoiced_amount: string;
  }>`
    SELECT
      COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS total_minutes,
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
      COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes,
      COALESCE(
        pg_catalog.sum(
          CASE
            WHEN te.billable AND te.hourly_rate IS NOT NULL AND te.billed_at IS NOT NULL
            THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
            ELSE 0
          END
        ),
        0
      )::text AS invoiced_amount
    FROM ludy_projects.time_entry te
    WHERE te.org_id = ${orgId}::uuid
      AND te.project_id = ${projectId}::uuid
      AND te.ended_at IS NOT NULL
      AND te.duration_minutes IS NOT NULL
      AND (
        te.task_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.task t
          WHERE t.org_id = te.org_id
            AND t.id = te.task_id
        )
      )`.execute(trx);
  const agg = rows[0];
  return {
    totalMinutes: Number(agg?.total_minutes ?? 0),
    billableMinutes: Number(agg?.billable_minutes ?? 0),
    nonBillableMinutes: Number(agg?.non_billable_minutes ?? 0),
    invoicedAmount: money(agg?.invoiced_amount ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
  };
}

async function loadPortalSnapshot(
  trx: Trx,
  orgId: string,
  projectId: string,
  now: Date,
  requestedPortalLinkId?: string,
): Promise<ProjectHandoverSnapshotPortal> {
  let linkQuery = trx
    .selectFrom('ludy_projects.portal_link')
    .select(['id', 'label', 'revoked_at', 'expires_at'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId);

  if (requestedPortalLinkId !== undefined) {
    linkQuery = linkQuery.where('id', '=', requestedPortalLinkId);
  } else {
    linkQuery = linkQuery
      .where('revoked_at', 'is', null)
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc');
  }

  const link = await linkQuery.limit(1).executeTakeFirst();
  if (requestedPortalLinkId !== undefined) {
    if (!link) {
      throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng này trong dự án');
    }
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }
    if (link.expires_at !== null && new Date(link.expires_at).getTime() <= now.getTime()) {
      throw new DomainError('PORTAL_LINK_EXPIRED', 409, 'Liên kết cổng khách hàng đã hết hạn');
    }
  }

  if (!link) {
    return {
      activeLinkId: null,
      activeLinkLabel: null,
      deliverableCount: 0,
      approvalRequiredCount: 0,
      approvedDeliverableCount: 0,
      changesRequestedCount: 0,
      deliverables: [],
    };
  }

  const [{ rows: taskRows }, { rows: verdictRows }] = await Promise.all([
    sql<{
      id: string;
      task_id: string;
      client_title: string | null;
      task_title: string | null;
      task_status: string | null;
      approval_required: boolean;
      from_meeting: boolean;
    }>`
      SELECT
        pt.id,
        pt.task_id,
        pt.client_title,
        CASE
          WHEN m.from_meeting THEN NULL
          ELSE t.title
        END AS task_title,
        t.status AS task_status,
        pt.approval_required,
        m.from_meeting
      FROM ludy_projects.portal_task pt
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      CROSS JOIN LATERAL (
        SELECT COALESCE((
          pg_catalog.jsonb_typeof(t.source_ref) = 'object'
          AND (
            pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
            OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
            OR (
              t.source_ref ->> 'type' = 'projects.roadmap_item'
              AND EXISTS (
                SELECT 1
                FROM ludy_projects.roadmap_signal rs
                WHERE rs.org_id = t.org_id
                  AND rs.roadmap_item_id = CASE
                    WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                  END
                  AND rs.source_type = 'meetings.meeting'
              )
            )
          )
        ), false) AS from_meeting
      ) m
      WHERE pt.org_id = ${orgId}::uuid
        AND pt.portal_link_id = ${link.id}::uuid
        AND pt.project_id = ${projectId}::uuid
        AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
      ORDER BY pt.sort_order ASC, pt.id ASC
      LIMIT 200`.execute(trx),
    sql<{
      portal_task_id: string;
      verdict: 'approved' | 'changes_requested' | 'comment';
    }>`
      SELECT DISTINCT ON (pf.portal_task_id)
        pf.portal_task_id,
        pf.verdict
      FROM ludy_projects.portal_feedback pf
      WHERE pf.org_id = ${orgId}::uuid
        AND pf.portal_link_id = ${link.id}::uuid
        AND pf.project_id = ${projectId}::uuid
        AND pf.portal_task_id IS NOT NULL
        AND pf.verdict IN ('approved', 'changes_requested')
      ORDER BY pf.portal_task_id, pf.created_at DESC, pf.id DESC`.execute(trx),
  ]);

  const latestVerdictByTask = new Map<string, 'approved' | 'changes_requested' | 'comment'>(
    verdictRows.map((r) => [r.portal_task_id, r.verdict]),
  );

  let approvalRequiredCount = 0;
  let approvedDeliverableCount = 0;
  let changesRequestedCount = 0;
  const deliverables: ProjectHandoverSnapshotDeliverable[] = taskRows.map((row) => {
    const approvalRequired = Boolean(row.approval_required);
    const latestVerdict = latestVerdictByTask.get(row.id) ?? null;
    if (approvalRequired) approvalRequiredCount++;
    if (latestVerdict === 'approved') approvedDeliverableCount++;
    if (latestVerdict === 'changes_requested') changesRequestedCount++;
    return {
      portalTaskId: row.id,
      taskId: row.task_id,
      title: (row.client_title ?? row.task_title ?? 'Hạng mục bàn giao').trim(),
      taskStatus: row.task_status,
      approvalRequired,
      latestVerdict,
    };
  });

  return {
    activeLinkId: link.id,
    activeLinkLabel: link.label,
    deliverableCount: deliverables.length,
    approvalRequiredCount,
    approvedDeliverableCount,
    changesRequestedCount,
    deliverables,
  };
}

/**
 * Builds strictly client-safe handover summary markdown from deterministic snapshot facts.
 * NEVER reads or includes internal labor cost, margin, expenses, or retrospective notes.
 */
function buildClientSummaryMarkdown(snapshot: ProjectHandoverPackSnapshot): string {
  const kindHeading =
    snapshot.kind === 'retainer_end'
      ? 'Báo cáo bàn giao chu kỳ Retainer'
      : 'Gói bàn giao hoàn tất dự án';

  const lines: string[] = [
    `# ${kindHeading}: ${snapshot.project.name}`,
    '',
    '## 1. Tổng hợp thời lượng thực hiện',
    `- Tổng giờ ghi nhận: ${snapshot.hours.totalLoggedHours} giờ (tính phí: ${snapshot.hours.billableHours} giờ, không tính phí: ${snapshot.hours.nonBillableHours} giờ).`,
  ];

  if (snapshot.hours.budgetHours !== null) {
    lines.push(
      `- Định mức giờ dự án: ${snapshot.hours.budgetHours} giờ (còn lại: ${snapshot.hours.hoursRemaining ?? '0.00'} giờ${snapshot.hours.hoursUtilizationPct !== null ? `, tỷ lệ sử dụng: ${snapshot.hours.hoursUtilizationPct}%` : ''}).`,
    );
  }

  if (snapshot.retainer !== null && snapshot.retainer.configured) {
    lines.push('');
    lines.push('## 2. Số dư giờ chu kỳ Retainer');
    if (snapshot.retainer.periodKey !== null) {
      lines.push(
        `- Chu kỳ: ${snapshot.retainer.periodKey}${snapshot.retainer.startOn && snapshot.retainer.endOn ? ` (${snapshot.retainer.startOn} đến ${snapshot.retainer.endOn})` : ''}.`,
      );
    }
    if (snapshot.retainer.effectiveCapHours !== null) {
      lines.push(
        `- Định mức khả dụng: ${snapshot.retainer.effectiveCapHours} giờ (gói: ${snapshot.retainer.hoursCap ?? '0.00'} giờ, chuyển kỳ trước: ${snapshot.retainer.carryInHours} giờ).`,
      );
    }
    lines.push(
      `- Đã sử dụng: ${snapshot.retainer.usedBillableHours} giờ | Còn lại: ${snapshot.retainer.remainingHours ?? '0.00'} giờ | Vượt mức: ${snapshot.retainer.overageHours} giờ.`,
    );
    if (snapshot.retainer.renewalOn !== null) {
      lines.push(`- Ngày gia hạn dự kiến: ${snapshot.retainer.renewalOn}.`);
    }
  }

  lines.push('');
  lines.push('## Cột mốc & Biên bản nghiệm thu (eSign)');
  if (snapshot.milestones.length === 0) {
    lines.push('- Chưa có cột mốc bàn giao nào được ghi nhận.');
  } else {
    for (const m of snapshot.milestones) {
      const certPart = m.acceptanceCertificateCode
        ? ` | Mã chứng thư nghiệm thu: ${m.acceptanceCertificateCode}`
        : '';
      const acceptedPart = m.acceptedAt ? ` | Đã nghiệm thu: ${m.acceptedAt.slice(0, 10)}` : '';
      lines.push(`- **${m.name}** (${m.status}, hoàn thành ${m.doneTaskCount}/${m.taskCount} việc${acceptedPart}${certPart})`);
    }
  }

  lines.push('');
  lines.push('## Hạng mục xác nhận trên Cổng khách hàng');
  if (snapshot.portal.deliverableCount === 0) {
    lines.push('- Chưa có hạng mục nào được chia sẻ trên Cổng khách hàng.');
  } else {
    lines.push(
      `- Tổng hạng mục: ${snapshot.portal.deliverableCount} | Yêu cầu duyệt: ${snapshot.portal.approvalRequiredCount} | Đã duyệt: ${snapshot.portal.approvedDeliverableCount} | Yêu cầu chỉnh sửa: ${snapshot.portal.changesRequestedCount}.`,
    );
    for (const d of snapshot.portal.deliverables) {
      const verdictText =
        d.latestVerdict === 'approved'
          ? 'Đã duyệt'
          : d.latestVerdict === 'changes_requested'
            ? 'Cần chỉnh sửa'
            : d.approvalRequired
              ? 'Chờ duyệt'
              : 'Chia sẻ tiến độ';
      lines.push(`- ${d.title} (${verdictText})`);
    }
  }

  if (snapshot.snags && (snapshot.snags.totalSnags > 0 || snapshot.snags.activeWarrantyCount > 0)) {
    lines.push('');
    lines.push('## Danh mục tồn đọng (Snag list) & Bảo hành');
    if (snapshot.snags.totalSnags > 0) {
      lines.push(
        `- Tổng mục tồn đọng: ${snapshot.snags.totalSnags} | Đang mở: ${snapshot.snags.openSnagCount} | Nghiêm trọng chưa nghiệm thu: ${snapshot.snags.openCriticalSnagCount} | Đã nghiệm thu đóng: ${snapshot.snags.verifiedSnagCount}.`,
      );
    }
    if (snapshot.snags.activeWarrantyCount > 0) {
      const endPart = snapshot.snags.latestWarrantyEndOn ? ` (hạn đến ${snapshot.snags.latestWarrantyEndOn})` : '';
      lines.push(`- Thẻ bảo hành đang hiệu lực: ${snapshot.snags.activeWarrantyCount}${endPart}.`);
    }
  }

  const raw = lines.join('\n').trim();
  if (raw.length <= PROJECT_PORTAL_UPDATE_BODY_MAX) return raw;
  const suffix = '\n...';
  return `${raw.slice(0, PROJECT_PORTAL_UPDATE_BODY_MAX - suffix.length).trimEnd()}${suffix}`;
}

/**
 * Builds strictly client-safe portal update payload for publish_to_portal.
 * Explicitly excludes snapshot.internalMargin, retro_what_went_well, retro_what_to_improve, and retro_action_items.
 * Never silently truncates approved client summary copy.
 */
function buildClientSafePortalUpdatePayload(
  projectName: string,
  kind: ProjectHandoverPackKind,
  clientSummaryMd: string,
  requestedTitle?: string,
): { title: string; bodyMd: string } {
  const defaultTitle =
    kind === 'retainer_end'
      ? `Bàn giao chu kỳ Retainer - ${projectName}`
      : `Gói bàn giao hoàn tất - ${projectName}`;
  const title = (requestedTitle?.trim() || defaultTitle).slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX).trim();
  const bodyMd = clientSummaryMd.trim();
  return { title, bodyMd };
}

/**
 * Builds internal org Wiki / SOP retrospective markdown from retrospective fields and delivery facts.
 * Does NOT leak manager-only labor cost/margin figures into shared org Wiki notes.
 */
function buildRetroWikiBody(
  project: Pick<ProjectRow, 'name' | 'status'>,
  kind: ProjectHandoverPackKind,
  snapshot: ProjectHandoverPackSnapshot,
  retroWhatWentWell: string,
  retroWhatToImprove: string,
  retroActionItems: readonly ProjectHandoverRetroActionItem[],
): string {
  const kindLabel = kind === 'retainer_end' ? 'Tổng kết chu kỳ Retainer' : 'Tổng kết hoàn tất dự án';
  const lines: string[] = [
    `# ${kindLabel}: ${project.name}`,
    '',
    '## Bối cảnh bàn giao',
    `- Trạng thái dự án: ${project.status}`,
    `- Thời lượng ghi nhận: ${snapshot.hours.totalLoggedHours} giờ (tính phí: ${snapshot.hours.billableHours} giờ, không tính phí: ${snapshot.hours.nonBillableHours} giờ)`,
    `- Số cột mốc: ${snapshot.milestones.length} (đã ký nghiệm thu eSign: ${snapshot.milestones.filter((m) => m.acceptanceCertificateCode !== null).length})`,
    '',
    '## Điểm làm tốt (What went well)',
    retroWhatWentWell.trim() || '- Chưa ghi nhận.',
    '',
    '## Điểm cần cải thiện (What to improve)',
    retroWhatToImprove.trim() || '- Chưa ghi nhận.',
    '',
    '## Hành động tiếp theo & cập nhật SOP',
  ];

  if (retroActionItems.length === 0) {
    lines.push('- Chưa có hành động tiếp theo.');
  } else {
    for (const item of retroActionItems) {
      const sopPrefix = item.createSop ? '[SOP] ' : '';
      const ownerPart = item.owner ? ` (Phụ trách: ${item.owner})` : '';
      const duePart = item.dueOn ? ` [Hạn: ${item.dueOn}]` : '';
      lines.push(`- [ ] ${sopPrefix}${item.title}${ownerPart}${duePart}`);
    }
  }

  return lines.join('\n').trim().slice(0, NOTE_BODY_MAX);
}

export const projectHandoverPackGenerateDraft = defineCommand({
  name: 'projects.handover_pack.generate_draft',
  input: zProjectHandoverPackGenerateDraftInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'org_id',
      'project_id',
      'kind',
      'status',
      'snapshot_json',
      'client_summary_md',
      'retro_what_went_well',
      'retro_what_to_improve',
      'retro_action_items',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    // Parallel zero-N+1 aggregation: 100% deterministic with AI off.
    const [timeTotals, budgetSummary, marginSummary, retainerStatus, milestones, portalSnapshot, snagsSnapshot] =
      await Promise.all([
        loadProjectLoggedTimeTotals(ctx.trx, ctx.orgId, project.id),
        loadProjectBudgetSummary(ctx.trx, ctx.orgId, project),
        isManager ? loadProjectMarginSummary(ctx.trx, ctx.orgId, project) : Promise.resolve(null),
        buildProjectRetainerStatus(ctx.trx, ctx.orgId, project, false),
        loadProjectMilestones(ctx.trx, ctx.orgId, project.id, false, true),
        loadPortalSnapshot(ctx.trx, ctx.orgId, project.id, ctx.now, input.portalLinkId),
        loadProjectHandoverSnagsSnapshot(ctx.trx, ctx.orgId, project.id),
      ]);

    const totalLoggedHours = minutesToHoursDecimalString(timeTotals.totalMinutes);
    const billableHours = minutesToHoursDecimalString(timeTotals.billableMinutes);
    const nonBillableHours = minutesToHoursDecimalString(timeTotals.nonBillableMinutes);

    const budgetSnapshot =
      budgetSummary.hasBudget ||
      money(budgetSummary.spentAmount).greaterThan(0) ||
      money(timeTotals.invoicedAmount).greaterThan(0)
        ? {
            currency: budgetSummary.currency,
            budgetAmount: budgetSummary.budgetAmount,
            spentBillableAmount: budgetSummary.spentAmount,
            invoicedAmount: timeTotals.invoicedAmount,
            remainingBudgetAmount: budgetSummary.remainingAmount,
          }
        : null;

    const retainerSnapshot: ProjectHandoverSnapshotRetainer | null = retainerStatus.configured
      ? {
          configured: true,
          cadence: retainerStatus.config.cadence,
          periodKey: retainerStatus.currentCycle?.periodKey ?? null,
          startOn: retainerStatus.currentCycle?.startOn ?? null,
          endOn: retainerStatus.currentCycle?.endOn ?? null,
          hoursCap: retainerStatus.currentCycle?.hoursCap ?? retainerStatus.config.hoursCap,
          carryInHours: retainerStatus.currentCycle?.carryInHours ?? '0.00',
          effectiveCapHours: retainerStatus.currentCycle?.effectiveCapHours ?? retainerStatus.config.hoursCap,
          usedBillableHours: retainerStatus.currentCycle?.usedBillableHours ?? '0.00',
          remainingHours: retainerStatus.currentCycle?.remainingHours ?? null,
          overageHours: retainerStatus.currentCycle?.overageHours ?? '0.00',
          burnPct: retainerStatus.currentCycle?.burnPct ?? null,
          burnStatus: retainerStatus.currentCycle?.burnStatus ?? null,
          renewalOn: retainerStatus.config.renewalOn,
        }
      : null;

    const milestoneSnapshots: ProjectHandoverSnapshotMilestone[] = milestones.map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      dueOn: m.targetOn,
      taskCount: m.taskCount,
      doneTaskCount: m.doneTaskCount,
      acceptedAt: m.acceptedAt ?? null,
      acceptanceCertificateCode: m.acceptanceCertificateCode ?? null,
      acceptanceEnvelopeId: m.acceptanceEnvelopeId ?? null,
    }));

    const snapshot: ProjectHandoverPackSnapshot = {
      generatedAt: ctx.now.toISOString(),
      kind: input.kind,
      project: {
        id: project.id,
        name: project.name,
        status: project.status,
        billingMode: project.billing_mode,
        startOn: project.start_on,
        targetOn: project.target_on,
      },
      hours: {
        totalLoggedHours,
        billableHours,
        nonBillableHours,
        budgetHours: budgetSummary.budgetHours,
        hoursRemaining: budgetSummary.remainingHours,
        hoursUtilizationPct: budgetSummary.hoursBurnPct,
      },
      budget: budgetSnapshot,
      retainer: retainerSnapshot,
      milestones: milestoneSnapshots,
      portal: portalSnapshot,
      snags: snagsSnapshot,
      // Strictly null for non-managers; managers retain internal margin for private review only (never published to portal).
      internalMargin: isManager ? marginSummary : null,
    };

    const clientSummaryMd = buildClientSummaryMarkdown(snapshot);

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_handover_pack')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        kind: input.kind,
        status: 'draft',
        snapshot_json: JSON.stringify(snapshot),
        client_summary_md: clientSummaryMd,
        retro_what_went_well: '',
        retro_what_to_improve: '',
        retro_action_items: '[]',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    const profiles = await memberProfilesMap(ctx.trx, [userId]);

    ctx.audit({
      projectId: project.id,
      packId: inserted.id,
      kind: inserted.kind,
      status: inserted.status,
      hasInternalMargin: isManager && marginSummary !== null,
      milestoneCount: milestoneSnapshots.length,
      deliverableCount: portalSnapshot.deliverableCount,
      clientSummaryMd: auditValue(HANDOVER_PACK_COLS, 'client_summary_md', inserted.client_summary_md),
    });
    await ctx.activity('projects.project', project.id, 'projects.handover_pack_drafted', 'Đã tạo bản nháp gói bàn giao dự án');

    return {
      pack: toHandoverPackView(inserted, profiles, isManager, new Set()),
      canManage: isManager,
      openCriticalSnagCount: snagsSnapshot.openCriticalSnagCount,
    };
  },
});

export const projectHandoverPackList = defineQuery({
  name: 'projects.handover_pack.list',
  input: zProjectHandoverPackListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverPackListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    const rows = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? 20)
      .execute()) as HandoverPackRow[];

    const userIds = new Set<string>();
    for (const r of rows) {
      if (r.created_by) userIds.add(r.created_by);
      if (r.approved_by) userIds.add(r.approved_by);
    }
    const profiles = await memberProfilesMap(ctx.trx, [...userIds]);
    const readableWikiNoteIds = await loadReadableWikiNoteIds(ctx, rows);

    return {
      projectId: project.id,
      canManage: isManager,
      packs: rows.map((row) => toHandoverPackView(row, profiles, isManager, readableWikiNoteIds)),
    };
  },
});

export const projectHandoverPackGet = defineQuery({
  name: 'projects.handover_pack.get',
  input: zProjectHandoverPackGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverPackMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .executeTakeFirst()) as HandoverPackRow | undefined;

    if (!row) throw packNotFound();

    const userIds = [row.created_by, row.approved_by].filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const readableWikiNoteIds = await loadReadableWikiNoteIds(ctx, [row]);

    return {
      pack: toHandoverPackView(row, profiles, isManager, readableWikiNoteIds),
      canManage: isManager,
    };
  },
});

export const projectHandoverPackUpdate = defineCommand({
  name: 'projects.handover_pack.update',
  input: zProjectHandoverPackUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'client_summary_md',
      'retro_what_went_well',
      'retro_what_to_improve',
      'retro_action_items',
      'status',
      'approved_by',
      'approved_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;

    if (!existing) throw packNotFound();

    const changingClientSummary =
      input.clientSummaryMd !== undefined && input.clientSummaryMd.trim() !== existing.client_summary_md;

    if (changingClientSummary && existing.status === 'published_to_portal') {
      throw new DomainError(
        'HANDOVER_PACK_PUBLISHED_LOCKED',
        409,
        'Bản tóm tắt khách hàng đã xuất bản lên cổng khách hàng nên không thể chỉnh sửa; bạn vẫn có thể cập nhật phần tổng kết nội bộ',
      );
    }

    if (changingClientSummary) {
      const storedEsign = parseSnapshot(existing.snapshot_json, existing, false).esign ?? null;
      if (storedEsign !== null) {
        let linkedStillActive = true;
        if (await isSignModuleActive(ctx)) {
          try {
            const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
              envelopeId: storedEsign.envelopeId,
            });
            linkedStillActive =
              priorLookup.status !== 'ok' ||
              !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
          } catch (err) {
            if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') {
              linkedStillActive = false;
            } else {
              throw err;
            }
          }
        }
        if (linkedStillActive) {
          throw new DomainError(
            'HANDOVER_PACK_ESIGN_LOCKED',
            409,
            'Bản tóm tắt khách hàng đang gắn hồ sơ eSign hoạt động hoặc đã ký nên không thể chỉnh sửa; bạn vẫn có thể cập nhật phần tổng kết nội bộ',
          );
        }
      }
    }

    if (changingClientSummary && existing.status === 'approved' && !isManager) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới chỉnh sửa được bản tóm tắt đã duyệt',
      );
    }

    const nextClientSummaryMd =
      input.clientSummaryMd !== undefined ? input.clientSummaryMd.trim() : existing.client_summary_md;
    const nextRetroWell =
      input.retroWhatWentWell !== undefined ? input.retroWhatWentWell.trim() : existing.retro_what_went_well;
    const nextRetroImprove =
      input.retroWhatToImprove !== undefined ? input.retroWhatToImprove.trim() : existing.retro_what_to_improve;
    const nextActionItemsJson =
      input.retroActionItems !== undefined
        ? JSON.stringify(normalizeActionItems(input.retroActionItems))
        : undefined;

    // Editing client_summary_md on an approved pack resets approval so it must be re-approved before portal publish.
    const resetApproval = changingClientSummary && existing.status === 'approved';

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handover_pack')
      .set({
        client_summary_md: nextClientSummaryMd,
        retro_what_went_well: nextRetroWell,
        retro_what_to_improve: nextRetroImprove,
        ...(nextActionItemsJson !== undefined ? { retro_action_items: nextActionItemsJson } : {}),
        ...(resetApproval ? { status: 'draft', approved_by: null, approved_at: null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    const userIds = [updated.created_by, updated.approved_by].filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const readableWikiNoteIds = await loadReadableWikiNoteIds(ctx, [updated]);

    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      status: updated.status,
      resetApproval,
      clientSummaryMd: auditValue(HANDOVER_PACK_COLS, 'client_summary_md', updated.client_summary_md),
      retroWhatWentWell: auditValue(HANDOVER_PACK_COLS, 'retro_what_went_well', updated.retro_what_went_well),
      retroWhatToImprove: auditValue(HANDOVER_PACK_COLS, 'retro_what_to_improve', updated.retro_what_to_improve),
    });

    return {
      pack: toHandoverPackView(updated, profiles, isManager, readableWikiNoteIds),
      canManage: isManager,
    };
  },
});

export const projectHandoverPackApprove = defineCommand({
  name: 'projects.handover_pack.approve',
  input: zProjectHandoverPackApproveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'status',
      'approved_by',
      'approved_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;

    if (!existing) throw packNotFound();

    if (existing.status === 'published_to_portal') {
      throw new DomainError(
        'HANDOVER_PACK_ALREADY_PUBLISHED',
        409,
        'Gói bàn giao này đã được xuất bản lên cổng khách hàng',
      );
    }

    if (existing.client_summary_md.trim() === '') {
      throw new DomainError(
        'HANDOVER_PACK_SUMMARY_REQUIRED',
        422,
        'Bản tóm tắt khách hàng không được để trống trước khi duyệt gói bàn giao',
      );
    }

    const updated =
      existing.status === 'approved' && existing.approved_at !== null
        ? existing
        : ((await ctx.trx
            .updateTable('ludy_projects.project_handover_pack')
            .set({
              status: 'approved',
              approved_by: userId,
              approved_at: ctx.now,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', existing.id)
            .returning(HANDOVER_PACK_SELECT_COLUMNS)
            .executeTakeFirstOrThrow()) as HandoverPackRow);

    const userIds = [updated.created_by, updated.approved_by].filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const readableWikiNoteIds = await loadReadableWikiNoteIds(ctx, [updated]);

    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      status: updated.status,
      approvedAt: toIsoOrNull(updated.approved_at),
    });
    if (existing.status !== 'approved') {
      await ctx.activity('projects.project', project.id, 'projects.handover_pack_approved', 'Đã duyệt gói bàn giao dự án');
    }

    return {
      pack: toHandoverPackView(updated, profiles, true, readableWikiNoteIds),
      canManage: true,
    };
  },
});

export const projectHandoverPackPublishToPortal = defineCommand({
  name: 'projects.handover_pack.publish_to_portal',
  input: zProjectHandoverPackPublishToPortalInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_update', [
      'org_id',
      'portal_link_id',
      'project_id',
      'title',
      'body_md',
      'status',
      'ai_assisted',
      'published_at',
      'published_by',
      'created_by',
      'created_at',
      'updated_at',
      'source_meeting_id',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'status',
      'portal_update_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackPublishToPortalResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;

    if (!existing) throw packNotFound();

    // Strict approval gate: never publish an unapproved draft to the Client Portal.
    if (existing.status === 'draft') {
      throw new DomainError(
        'HANDOVER_PACK_NOT_APPROVED',
        409,
        'Gói bàn giao cần được duyệt trước khi xuất bản lên cổng khách hàng',
      );
    }

    if (existing.status === 'published_to_portal') {
      throw new DomainError(
        'HANDOVER_PACK_ALREADY_PUBLISHED',
        409,
        'Gói bàn giao này đã được xuất bản lên cổng khách hàng',
      );
    }

    const snagsSnapshot = await loadProjectHandoverSnagsSnapshot(ctx.trx, ctx.orgId, project.id);
    if (input.requireZeroCriticalSnags === true && snagsSnapshot.openCriticalSnagCount > 0) {
      throw new DomainError(
        'HANDOVER_PACK_CRITICAL_SNAGS_OPEN',
        409,
        'Dự án vẫn còn mục tồn đọng mức nghiêm trọng chưa được khắc phục và nghiệm thu',
      );
    }

    const trimmedSummary = existing.client_summary_md.trim();
    if (trimmedSummary === '') {
      throw new DomainError(
        'HANDOVER_PACK_SUMMARY_REQUIRED',
        422,
        'Bản tóm tắt khách hàng không được để trống khi xuất bản lên cổng khách hàng',
      );
    }
    if (trimmedSummary.length > PROJECT_PORTAL_UPDATE_BODY_MAX) {
      throw new DomainError(
        'HANDOVER_PACK_SUMMARY_TOO_LONG',
        422,
        `Bản tóm tắt khách hàng vượt quá giới hạn ${PROJECT_PORTAL_UPDATE_BODY_MAX} ký tự của cổng khách hàng; vui lòng rút gọn và duyệt lại trước khi xuất bản`,
      );
    }

    let linkQuery = ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(['id', 'revoked_at', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.portalLinkId !== undefined) {
      linkQuery = linkQuery.where('id', '=', input.portalLinkId);
    } else {
      linkQuery = linkQuery
        .where('revoked_at', 'is', null)
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', ctx.now)]))
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc');
    }

    const portalLink = await linkQuery.limit(1).forUpdate().executeTakeFirst();
    if (!portalLink) {
      throw new DomainError(
        'PORTAL_LINK_NOT_FOUND',
        404,
        'Dự án chưa có liên kết cổng khách hàng đang hoạt động để xuất bản gói bàn giao',
      );
    }
    if (portalLink.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }
    if (portalLink.expires_at !== null && new Date(portalLink.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('PORTAL_LINK_EXPIRED', 409, 'Liên kết cổng khách hàng đã hết hạn');
    }

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.portal_update')
      .select(sql<string>`pg_catalog.count(*)::text`.as('count'))
      .where('org_id', '=', ctx.orgId)
      .where('portal_link_id', '=', portalLink.id)
      .executeTakeFirst();
    if (Number(countRow?.count ?? 0) >= PROJECT_PORTAL_UPDATES_MAX) {
      throw new DomainError('PORTAL_UPDATE_LIMIT_REACHED', 422, 'Liên kết đã đạt giới hạn tối đa số bản cập nhật');
    }

    // Build strictly client-safe portal update: ZERO internal labor cost, margin, expenses, or retrospective notes.
    const { title, bodyMd } = buildClientSafePortalUpdatePayload(
      project.name,
      existing.kind,
      existing.client_summary_md,
      input.title,
    );

    const createdUpdate = await ctx.trx
      .insertInto('ludy_projects.portal_update')
      .values({
        org_id: ctx.orgId,
        portal_link_id: portalLink.id,
        project_id: project.id,
        title,
        body_md: bodyMd,
        status: 'published',
        ai_assisted: false,
        published_at: ctx.now,
        published_by: userId,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
        source_meeting_id: null,
      })
      .returning(['id', 'published_at'])
      .executeTakeFirstOrThrow();

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handover_pack')
      .set({
        status: 'published_to_portal',
        portal_update_id: createdUpdate.id,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    const userIds = [updated.created_by, updated.approved_by].filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const readableWikiNoteIds = await loadReadableWikiNoteIds(ctx, [updated]);
    const publishedAtIso = toIso(createdUpdate.published_at ?? ctx.now);

    await ctx.emit('projects.handover_pack.published_to_portal', {
      projectId: project.id,
      packId: updated.id,
      portalLinkId: portalLink.id,
      portalUpdateId: createdUpdate.id,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.handover_pack_published',
      'Đã xuất bản gói bàn giao lên cổng khách hàng',
    );
    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      portalLinkId: portalLink.id,
      portalUpdateId: createdUpdate.id,
      title: auditValue(PORTAL_UPDATE_COLS, 'title', title),
      bodyMd: auditValue(PORTAL_UPDATE_COLS, 'body_md', bodyMd),
      publishedAt: publishedAtIso,
    });

    return {
      pack: toHandoverPackView(updated, profiles, true, readableWikiNoteIds),
      portalUpdateId: createdUpdate.id,
      portalLinkId: portalLink.id,
      publishedAt: publishedAtIso,
      openCriticalSnagCount: snagsSnapshot.openCriticalSnagCount,
    };
  },
});

// Calls notes.note.create / notes.note.update and notes.link.add via ctx.run / ctx.tryRun, so omits `writes`
// (same pattern as projects.weekly_status.share_note and projects.task.create_from_note; enforced by projects.test.ts).
export const projectHandoverPackSaveRetroToWiki = defineCommand({
  name: 'projects.handover_pack.save_retro_to_wiki',
  input: zProjectHandoverPackSaveRetroToWikiInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackSaveRetroToWikiResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    if (!(await isNotesModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ghi chú (Notes) chưa được bật cho công ty này', {
        module: 'notes',
      });
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;

    if (!existing) throw packNotFound();

    const safeSnapshot = parseSnapshot(existing.snapshot_json, existing, false);
    const actionItems = parseStoredActionItems(existing.retro_action_items);

    const defaultTitle =
      existing.kind === 'retainer_end'
        ? `Tổng kết chu kỳ Retainer - ${project.name}`
        : `Bài học kinh nghiệm & SOP - ${project.name}`;
    const noteTitle = (input.title?.trim() || defaultTitle).slice(0, NOTE_TITLE_MAX).trim();
    const noteBody = buildRetroWikiBody(
      project,
      existing.kind,
      safeSnapshot,
      existing.retro_what_went_well,
      existing.retro_what_to_improve,
      actionItems,
    );

    const isPrivateProject = project.visibility === 'private';
    let note: { noteId: string; revision: number } | null = null;
    let alreadyLinkedToProject = false;
    if (existing.saved_wiki_note_id !== null) {
      let existingNoteRevision: number | null = null;
      let existingNoteHasLink = false;
      try {
        const lookup = await ctx.query<{
          revision: number;
          deletedAt: string | null;
          visibility: 'private' | 'org';
          editableByOrg?: boolean;
          links?: ReadonlyArray<{ targetType: string; targetId: string }>;
        }>('notes.note.get', {
          noteId: existing.saved_wiki_note_id,
        });
        const visibilityMatches = isPrivateProject
          ? lookup.status === 'ok' && lookup.value.visibility === 'private' && lookup.value.editableByOrg === false
          : lookup.status === 'ok' && lookup.value.visibility === 'org' && lookup.value.editableByOrg === true;
        if (lookup.status === 'ok' && lookup.value.deletedAt === null && visibilityMatches) {
          existingNoteRevision = lookup.value.revision;
          existingNoteHasLink =
            lookup.value.links?.some((l) => l.targetType === 'projects.project' && l.targetId === project.id) ?? false;
        }
      } catch (err) {
        if (!(err instanceof DomainError) || (err.code !== 'NOTE_NOT_FOUND' && err.code !== 'FORBIDDEN')) {
          throw err;
        }
      }
      if (existingNoteRevision !== null) {
        const updatedNote = await ctx.tryRun<{ noteId: string; revision: number }>(
          'notes.note.update',
          {
            noteId: existing.saved_wiki_note_id,
            revision: existingNoteRevision,
            title: noteTitle,
            body: noteBody,
            tags: [PROJECT_HANDOVER_PACK_WIKI_TAG],
          },
          {
            recover: (r) =>
              r.code === 'NOTE_AUTHOR_ONLY' ||
              r.code === 'NOTE_NOT_FOUND' ||
              r.code === 'NOTE_IN_TRASH' ||
              r.code === 'NOTE_CONFLICT',
          },
        );
        if (updatedNote.status === 'ok') {
          note = updatedNote.value;
          alreadyLinkedToProject = existingNoteHasLink;
        }
      }
    }
    if (note === null) {
      note = await ctx.run<{ noteId: string; revision: number }>('notes.note.create', {
        title: noteTitle,
        body: noteBody,
        tags: [PROJECT_HANDOVER_PACK_WIKI_TAG],
        visibility: isPrivateProject ? 'private' : 'org',
        editableByOrg: !isPrivateProject,
        docKind: input.docKind ?? 'note',
        tainted: false,
      });
    }

    let linkedToProject = alreadyLinkedToProject;
    if (!linkedToProject) {
      const linked = await ctx.tryRun(
        'notes.link.add',
        { noteId: note.noteId, targetType: 'projects.project', targetId: project.id },
        {
          recover: (r) =>
            r.code === 'NOTE_AUTHOR_ONLY' || r.code === 'NOTE_LINK_LIMIT' || r.code === 'NOTE_LINK_EXISTS',
        },
      );
      linkedToProject =
        linked.status === 'ok' || (linked.status === 'refused' && linked.refusal.code === 'NOTE_LINK_EXISTS');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handover_pack')
      .set({
        saved_wiki_note_id: note.noteId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    const userIds = [updated.created_by, updated.approved_by].filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, userIds);

    // Never record a private note's UUID in org-wide events or audit_event (ADR-0037).
    await ctx.emit('projects.handover_pack.retro_saved_to_wiki', {
      projectId: project.id,
      packId: updated.id,
      ...(isPrivateProject ? { visibility: 'private' as const } : { noteId: note.noteId }),
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.handover_pack_retro_saved',
      isPrivateProject
        ? 'Đã lưu bài học kinh nghiệm dự án vào ghi chú riêng tư'
        : 'Đã lưu bài học kinh nghiệm dự án vào Wiki công ty',
    );
    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      ...(isPrivateProject ? { savedNoteVisibility: 'private' as const } : { noteId: note.noteId }),
      revision: note.revision,
      linkedToProject,
    });

    return {
      pack: toHandoverPackView(updated, profiles, isManager, new Set([note.noteId])),
      noteId: note.noteId,
      revision: note.revision,
      linkedToProject,
    };
  },
});

// ---------------------------------------------------------------------------
// Wave 31C Slice 3 (#10195): Read-only @Vy source queries (strict dual isolation)
// ---------------------------------------------------------------------------

export interface ProjectHandoverVyClientMilestoneFact {
  name: string;
  status: string;
  targetDate: string | null;
  completedAt: string | null;
  progressPct: number;
}

export interface ProjectHandoverVyClientDeliverableFact {
  title: string;
  status: string;
  milestoneName: string | null;
  completedAt: string | null;
}

/** Strictly client-safe source payload: zero internalMargin, budget caps, expenses, retro, or private notes. */
export interface ProjectHandoverVyClientSummarySource {
  projectId: string;
  packId: string;
  packKind: ProjectHandoverPackKind;
  projectName: string;
  milestones: ProjectHandoverVyClientMilestoneFact[];
  deliverables: ProjectHandoverVyClientDeliverableFact[];
  hoursLogged: string;
  billableHours: string;
  billedTotal: string | null;
  currency: string | null;
  existingClientSummaryMd: string;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectHandoverVyRetroMilestoneMetric {
  name: string;
  status: string;
  targetDate: string | null;
  completedAt: string | null;
  totalTasks: number;
  completedTasks: number;
  overdueTasks: number;
  varianceDays: number | null;
}

export interface ProjectHandoverVyRetroMarginFact {
  revenueAmount: string | null;
  laborCostAmount: string;
  expenseAmount: string;
  totalCostAmount: string;
  marginAmount: string | null;
  marginPct: string | null;
  currency: string;
}

/** Internal-only source payload: delivery metrics + manager-gated internalMargin; zero private notes (ADR-0037). */
export interface ProjectHandoverVyRetrospectiveSource {
  projectId: string;
  packId: string;
  packKind: ProjectHandoverPackKind;
  projectName: string;
  callerIsManager: boolean;
  deliveryMetrics: {
    totalTasks: number;
    completedTasks: number;
    overdueTasks: number;
    inProgressTasks: number;
    totalMilestones: number;
    completedMilestones: number;
    deliverableCount: number;
    loggedHours: string;
    billableHours: string;
    nonBillableHours: string;
    budgetHours: string | null;
    hoursUtilizationPct: string | null;
  };
  milestones: ProjectHandoverVyRetroMilestoneMetric[];
  internalMargin: ProjectHandoverVyRetroMarginFact | null;
  existingRetroWentWell: string;
  existingRetroImprove: string;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function calendarDayDiff(fromIso: string, toIsoDay: string): number | null {
  const fromMs = Date.parse(`${fromIso.slice(0, 10)}T00:00:00Z`);
  const toMs = Date.parse(`${toIsoDay.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

/**
 * Strictly client-safe read-only source query for Flow 1 (@Vy client handover narrative).
 * Never selects retro columns, never reads expenses/cost rates/private notes, always redacts internalMargin,
 * and re-verifies deliverables against from_meeting exclusion.
 */
export const projectHandoverPackVyClientSummarySource = defineQuery({
  name: 'projects.handover_pack.vy_client_summary_source',
  input: zProjectHandoverPackVyDraftClientSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverVyClientSummarySource> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const [row, aiMeta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['id', 'project_id', 'kind', 'snapshot_json', 'client_summary_md', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.packId)
        .executeTakeFirst(),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);
    if (!row) throw packNotFound();

    // Always pass isManager = false so internalMargin is structurally redacted on client summary reads.
    const snapshot = parseSnapshot(row.snapshot_json, row, false);

    // Defense-in-depth: re-verify every snapshot deliverable against live from_meeting flags and client_title.
    const portalTaskIds = snapshot.portal.deliverables.map((d) => d.portalTaskId);
    const safeTitleByPortalTaskId = new Map<string, { allowed: boolean; title: string | null }>();
    if (portalTaskIds.length > 0) {
      const { rows: liveRows } = await sql<{
        id: string;
        client_title: string | null;
        from_meeting: boolean;
      }>`
        SELECT
          pt.id,
          pt.client_title,
          COALESCE((
            pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = t.org_id
                    AND rs.roadmap_item_id = CASE
                      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                    END
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          ), false) AS from_meeting
        FROM ludy_projects.portal_task pt
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND pt.id = ANY(${portalTaskIds}::uuid[])`.execute(ctx.trx);
      for (const live of liveRows) {
        const cleanClientTitle = live.client_title?.trim() ?? null;
        safeTitleByPortalTaskId.set(live.id, {
          allowed: cleanClientTitle !== null || !live.from_meeting,
          title: cleanClientTitle,
        });
      }
    }

    const milestones: ProjectHandoverVyClientMilestoneFact[] = snapshot.milestones.map((m) => ({
      name: m.name,
      status: m.status,
      targetDate: m.dueOn,
      completedAt: m.acceptedAt ? m.acceptedAt.slice(0, 10) : null,
      progressPct: m.taskCount > 0 ? Math.round((m.doneTaskCount / m.taskCount) * 100) : m.status === 'completed' ? 100 : 0,
    }));

    const deliverables: ProjectHandoverVyClientDeliverableFact[] = [];
    for (const d of snapshot.portal.deliverables) {
      const check = safeTitleByPortalTaskId.get(d.portalTaskId);
      if (check && !check.allowed) continue;
      const title = check?.title ?? d.title;
      deliverables.push({
        title,
        status: d.taskStatus ?? 'done',
        milestoneName: null,
        completedAt: null,
      });
    }

    return {
      projectId: project.id,
      packId: row.id,
      packKind: row.kind,
      projectName: snapshot.project.name || project.name,
      milestones,
      deliverables,
      hoursLogged: snapshot.hours.totalLoggedHours,
      billableHours: snapshot.hours.billableHours,
      billedTotal:
        snapshot.budget && new Decimal(snapshot.budget.invoicedAmount).gt(0)
          ? snapshot.budget.invoicedAmount
          : null,
      currency:
        snapshot.budget && new Decimal(snapshot.budget.invoicedAmount).gt(0)
          ? snapshot.budget.currency
          : null,
      existingClientSummaryMd: row.client_summary_md,
      todayVn: aiMeta.todayVn,
      aiAllowed: ctx.role !== null && ctx.role !== 'viewer',
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

/**
 * Internal-only read-only source query for Flow 2 (@Vy internal retrospective).
 * Aggregates delivery metrics under caller RLS, gates internalMargin strictly to managers,
 * and NEVER reads private notes (ADR-0037).
 */
export const projectHandoverPackVyRetrospectiveSource = defineQuery({
  name: 'projects.handover_pack.vy_retrospective_source',
  input: zProjectHandoverPackVyDraftRetrospectiveInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverVyRetrospectiveSource> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const isManager = canManageProject(ctx.role, userOf(ctx.actor), project.owner_user_id);

    const [row, aiMeta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select([
          'id',
          'project_id',
          'kind',
          'snapshot_json',
          'retro_what_went_well',
          'retro_what_to_improve',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.packId)
        .executeTakeFirst(),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);
    if (!row) throw packNotFound();

    const snapshot = parseSnapshot(row.snapshot_json, row, isManager);

    const [{ rows: overallRows }, { rows: milestoneStatRows }] = await Promise.all([
      sql<{
        total_tasks: number;
        completed_tasks: number;
        in_progress_tasks: number;
        overdue_tasks: number;
      }>`
        SELECT
          pg_catalog.count(t.id)::int AS total_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS completed_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'in_progress')::int AS in_progress_tasks,
          pg_catalog.count(t.id) FILTER (
            WHERE t.status NOT IN ('done', 'cancelled')
              AND t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${aiMeta.todayVn}::date
          )::int AS overdue_tasks
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid`.execute(ctx.trx),
      sql<{
        milestone_id: string;
        total_tasks: number;
        completed_tasks: number;
        overdue_tasks: number;
      }>`
        SELECT
          pt.milestone_id,
          pg_catalog.count(t.id)::int AS total_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS completed_tasks,
          pg_catalog.count(t.id) FILTER (
            WHERE t.status NOT IN ('done', 'cancelled')
              AND t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${aiMeta.todayVn}::date
          )::int AS overdue_tasks
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND pt.milestone_id IS NOT NULL
        GROUP BY pt.milestone_id`.execute(ctx.trx),
    ]);

    const overall = overallRows[0];
    const statsByMilestone = new Map(milestoneStatRows.map((s) => [s.milestone_id, s]));

    const milestones: ProjectHandoverVyRetroMilestoneMetric[] = snapshot.milestones.map((m) => {
      const stats = statsByMilestone.get(m.id);
      const completedDay = m.acceptedAt ? m.acceptedAt.slice(0, 10) : null;
      let varianceDays: number | null = null;
      if (m.dueOn) {
        if (completedDay) {
          varianceDays = calendarDayDiff(m.dueOn, completedDay);
        } else if (m.status !== 'completed' && m.dueOn < aiMeta.todayVn) {
          varianceDays = calendarDayDiff(m.dueOn, aiMeta.todayVn);
        }
      }
      return {
        name: m.name,
        status: m.status,
        targetDate: m.dueOn,
        completedAt: completedDay,
        totalTasks: stats ? Number(stats.total_tasks) : m.taskCount,
        completedTasks: stats ? Number(stats.completed_tasks) : m.doneTaskCount,
        overdueTasks: stats ? Number(stats.overdue_tasks) : 0,
        varianceDays,
      };
    });

    const completedMilestones = snapshot.milestones.filter((m) => m.status === 'completed').length;
    const rawMargin = isManager ? snapshot.internalMargin : null;
    const internalMargin: ProjectHandoverVyRetroMarginFact | null = rawMargin
      ? {
          revenueAmount: rawMargin.budgetAmount,
          laborCostAmount: rawMargin.laborCostAmount,
          expenseAmount: rawMargin.expenseTotalAmount,
          totalCostAmount: rawMargin.totalActualCostAmount,
          marginAmount: rawMargin.grossMarginAmount,
          marginPct: rawMargin.grossMarginPct,
          currency: rawMargin.currency,
        }
      : null;

    return {
      projectId: project.id,
      packId: row.id,
      packKind: row.kind,
      projectName: snapshot.project.name || project.name,
      callerIsManager: isManager,
      deliveryMetrics: {
        totalTasks: Number(overall?.total_tasks ?? 0),
        completedTasks: Number(overall?.completed_tasks ?? 0),
        overdueTasks: Number(overall?.overdue_tasks ?? 0),
        inProgressTasks: Number(overall?.in_progress_tasks ?? 0),
        totalMilestones: snapshot.milestones.length,
        completedMilestones,
        deliverableCount: snapshot.portal.deliverableCount,
        loggedHours: snapshot.hours.totalLoggedHours,
        billableHours: snapshot.hours.billableHours,
        nonBillableHours: snapshot.hours.nonBillableHours,
        budgetHours: snapshot.hours.budgetHours,
        hoursUtilizationPct: snapshot.hours.hoursUtilizationPct,
      },
      milestones,
      internalMargin,
      existingRetroWentWell: row.retro_what_went_well,
      existingRetroImprove: row.retro_what_to_improve,
      todayVn: aiMeta.todayVn,
      aiAllowed: ctx.role !== null && ctx.role !== 'viewer',
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectHandoverPackLinkEsign = defineCommand({
  name: 'projects.handover_pack.link_esign',
  input: zProjectHandoverPackLinkEsignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Structural enforcement: link_esign ONLY writes snapshot_json + updated_at; never auto-approves or auto-publishes.
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'snapshot_json',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackLinkEsignResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'HANDOVER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
        422,
        'Dự án riêng tư không gắn hồ sơ eSign chia sẻ cho gói bàn giao',
      );
    }

    if (!(await isSignModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const envelopeLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: input.envelopeId,
    });
    if (envelopeLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }
    const { envelope } = envelopeLookup.value;
    if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
      throw new DomainError(
        'HANDOVER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Hồ sơ eSign không thuộc dự án này hoặc không có loại nguồn nghiệm thu dự án',
      );
    }
    if (TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status)) {
      throw new DomainError(
        'HANDOVER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Không thể gắn hồ sơ eSign đã bị từ chối, hủy hoặc hết hạn vào gói bàn giao',
      );
    }

    // Deterministic lock order: shared org-envelope lock first, then handover-envelope lock, then handover row.
    const sharedEnvLockKey = `projects.esign.envelope:${ctx.orgId}:${envelope.id}`;
    const packEnvLockKey = `projects.handover_pack.envelope:${ctx.orgId}:${envelope.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${sharedEnvLockKey}, 0))`.execute(
      ctx.trx,
    );
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${packEnvLockKey}, 0))`.execute(
      ctx.trx,
    );

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;
    if (!existing) throw packNotFound();

    // Parse with isManager = true so internalMargin is preserved intact when persisting snapshot_json.
    const currentSnapshot = parseSnapshot(existing.snapshot_json, existing, true);
    const currentEsign = currentSnapshot.esign ?? null;

    if (currentEsign && currentEsign.envelopeId === envelope.id) {
      const [profiles, readableWikiNoteIds] = await Promise.all([
        memberProfilesMap(
          ctx.trx,
          [existing.created_by, existing.approved_by].filter((id): id is string => id !== null),
        ),
        loadReadableWikiNoteIds(ctx, [existing]),
      ]);
      return {
        pack: toHandoverPackView(existing, profiles, true, readableWikiNoteIds),
        canManage: true,
        envelopeId: envelope.id,
        envelopeStatus: envelope.status,
      };
    }

    if (currentEsign) {
      let priorStillActive = false;
      try {
        const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
          envelopeId: currentEsign.envelopeId,
        });
        priorStillActive =
          priorLookup.status === 'ok' &&
          !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
      } catch (err) {
        if (
          err instanceof DomainError &&
          (err.code === 'SIGN_ENVELOPE_NOT_FOUND' || err.code === 'FORBIDDEN' || err.code === 'SIGN_FORBIDDEN')
        ) {
          priorStillActive = false;
        } else {
          throw err;
        }
      }
      if (priorStillActive) {
        throw new DomainError(
          'HANDOVER_ESIGN_ALREADY_LINKED',
          409,
          'Gói bàn giao đã gắn một hồ sơ eSign đang hoạt động; chỉ được thay thế khi hồ sơ cũ bị từ chối, hủy hoặc hết hạn',
        );
      }
    }

    const [otherHandoverPack, otherChangeOrder, otherMilestone] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where(sql<boolean>`snapshot_json -> 'esign' ->> 'envelopeId' = ${envelope.id}`)
        .where('id', '<>', existing.id)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('esign_envelope_id', '=', envelope.id)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('acceptance_envelope_id', '=', envelope.id)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (otherHandoverPack || otherChangeOrder || otherMilestone) {
      throw new DomainError(
        'HANDOVER_ESIGN_ENVELOPE_IN_USE',
        409,
        'Hồ sơ eSign này đã được gắn với một gói bàn giao, phụ lục hoặc cột mốc khác trong dự án',
      );
    }

    const nextEsign: ProjectHandoverSnapshotEsign = {
      envelopeId: envelope.id,
      linkedAt: ctx.now.toISOString(),
      certificateCode: null,
      signedAt: null,
    };
    const nextSnapshot: ProjectHandoverPackSnapshot = {
      ...currentSnapshot,
      esign: nextEsign,
    };

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handover_pack')
      .set({
        snapshot_json: JSON.stringify(nextSnapshot),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    const [profiles, readableWikiNoteIds] = await Promise.all([
      memberProfilesMap(
        ctx.trx,
        [updated.created_by, updated.approved_by].filter((id): id is string => id !== null),
      ),
      loadReadableWikiNoteIds(ctx, [updated]),
    ]);

    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      previousEnvelopeId: currentEsign?.envelopeId ?? null,
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
    });

    return {
      pack: toHandoverPackView(updated, profiles, true, readableWikiNoteIds),
      canManage: true,
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
    };
  },
});

export const projectHandoverPackSyncEsign = defineCommand({
  name: 'projects.handover_pack.sync_esign',
  input: zProjectHandoverPackSyncEsignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Structural enforcement: sync_esign ONLY writes snapshot_json + updated_at; NEVER auto-approves or auto-publishes.
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handover_pack', [
      'snapshot_json',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverPackSyncEsignResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'HANDOVER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
        422,
        'Dự án riêng tư không đồng bộ trạng thái eSign cho gói bàn giao',
      );
    }

    if (!(await isSignModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .forUpdate()
      .executeTakeFirst()) as HandoverPackRow | undefined;
    if (!existing) throw packNotFound();

    const currentSnapshot = parseSnapshot(existing.snapshot_json, existing, true);
    const currentEsign = currentSnapshot.esign ?? null;
    if (!currentEsign) {
      throw new DomainError(
        'HANDOVER_ESIGN_NOT_LINKED',
        422,
        'Gói bàn giao này chưa được gắn hồ sơ eSign',
      );
    }

    const envelopeLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: currentEsign.envelopeId,
    });
    if (envelopeLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }
    const { envelope } = envelopeLookup.value;
    if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
      throw new DomainError(
        'HANDOVER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Hồ sơ eSign gắn với gói bàn giao không còn khớp với dự án này',
      );
    }

    const safeCert = extractSafeCertificateCode(envelope.certificateCode);

    const buildResponse = async (
      row: HandoverPackRow,
      synced: boolean,
      signedAt: string | null,
      certCode: string | null,
    ): Promise<ProjectHandoverPackSyncEsignResult> => {
      const [profiles, readableWikiNoteIds] = await Promise.all([
        memberProfilesMap(
          ctx.trx,
          [row.created_by, row.approved_by].filter((id): id is string => id !== null),
        ),
        loadReadableWikiNoteIds(ctx, [row]),
      ]);
      return {
        synced,
        pack: toHandoverPackView(row, profiles, true, readableWikiNoteIds),
        canManage: true,
        envelopeId: envelope.id,
        envelopeStatus: envelope.status,
        sealStatus: envelope.sealStatus ?? null,
        certificateCode: certCode,
        certificateVerifyPath: toCertificateVerifyPath(certCode),
        signedAt,
      };
    };

    if (envelope.status !== 'completed') {
      return buildResponse(existing, false, currentEsign.signedAt, currentEsign.certificateCode ?? safeCert);
    }

    const nextSignedAt = currentEsign.signedAt ?? envelope.completedAt ?? ctx.now.toISOString();
    const nextCert = safeCert ?? currentEsign.certificateCode;
    const changed =
      nextSignedAt !== currentEsign.signedAt || nextCert !== currentEsign.certificateCode;

    if (!changed) {
      return buildResponse(existing, false, nextSignedAt, nextCert);
    }

    const nextEsign: ProjectHandoverSnapshotEsign = {
      envelopeId: currentEsign.envelopeId,
      linkedAt: currentEsign.linkedAt,
      certificateCode: nextCert,
      signedAt: nextSignedAt,
    };
    const nextSnapshot: ProjectHandoverPackSnapshot = {
      ...currentSnapshot,
      esign: nextEsign,
    };

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handover_pack')
      .set({
        snapshot_json: JSON.stringify(nextSnapshot),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_PACK_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as HandoverPackRow;

    ctx.audit({
      projectId: project.id,
      packId: updated.id,
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
      hasCertificateCode: nextCert !== null,
      signedAt: nextSignedAt,
    });

    return buildResponse(updated, true, nextSignedAt, nextCert);
  },
});

export const projectHandoverPackEsignStatus = defineQuery({
  name: 'projects.handover_pack.esign_status',
  input: zProjectHandoverPackEsignStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverPackEsignStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select(HANDOVER_PACK_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.packId)
      .executeTakeFirst()) as HandoverPackRow | undefined;
    if (!row) throw packNotFound();

    // Parse with isManager = false so internalMargin is never exposed in this read path.
    const snapshot = parseSnapshot(row.snapshot_json, row, false);
    const storedEsign = snapshot.esign ?? null;

    if (project.visibility === 'private' || !(await isSignModuleActive(ctx))) {
      return {
        projectId: project.id,
        packId: row.id,
        packStatus: row.status,
        signActive: false,
        envelopeId: null,
        linkedAt: null,
        envelopeStatus: null,
        sealStatus: null,
        certificateCode: null,
        certificateVerifyPath: null,
        signedAt: null,
        completedAt: null,
        declinedAt: null,
        voidedAt: null,
        expiredAt: null,
        signedCount: 0,
        totalSigners: 0,
        canSync: false,
        needsSync: false,
        needsRelink: false,
      };
    }

    if (!storedEsign) {
      return {
        projectId: project.id,
        packId: row.id,
        packStatus: row.status,
        signActive: true,
        envelopeId: null,
        linkedAt: null,
        envelopeStatus: null,
        sealStatus: null,
        certificateCode: null,
        certificateVerifyPath: null,
        signedAt: null,
        completedAt: null,
        declinedAt: null,
        voidedAt: null,
        expiredAt: null,
        signedCount: 0,
        totalSigners: 0,
        canSync: false,
        needsSync: false,
        needsRelink: false,
      };
    }

    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const isArchived = project.status === 'archived';

    let lookupValue: SignEnvelopeLookupResult | null = null;
    try {
      const lookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
        envelopeId: storedEsign.envelopeId,
      });
      if (
        lookup.status === 'ok' &&
        lookup.value.envelope.sourceKind === 'project_acceptance' &&
        lookup.value.envelope.sourceId === project.id
      ) {
        lookupValue = lookup.value;
      }
    } catch {
      lookupValue = null;
    }

    const envelope = lookupValue?.envelope ?? null;
    const liveCert = extractSafeCertificateCode(envelope?.certificateCode);
    const storedCert = extractSafeCertificateCode(storedEsign.certificateCode);
    const effectiveCert = liveCert ?? storedCert;
    const counts = countNonCcSigners(lookupValue?.signers);
    const needsSync =
      envelope !== null &&
      envelope.status === 'completed' &&
      (storedEsign.signedAt === null || (liveCert !== null && storedCert !== liveCert));
    const needsRelink =
      envelope === null || TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status);

    return {
      projectId: project.id,
      packId: row.id,
      packStatus: row.status,
      signActive: true,
      envelopeId: storedEsign.envelopeId,
      linkedAt: storedEsign.linkedAt,
      envelopeStatus: envelope?.status ?? null,
      sealStatus: envelope?.sealStatus ?? null,
      certificateCode: effectiveCert,
      certificateVerifyPath: toCertificateVerifyPath(effectiveCert),
      signedAt: storedEsign.signedAt,
      completedAt: envelope?.completedAt ?? null,
      declinedAt: envelope?.declinedAt ?? null,
      voidedAt: envelope?.voidedAt ?? null,
      expiredAt: envelope?.expiredAt ?? null,
      signedCount: counts.signedCount,
      totalSigners: counts.totalSigners,
      canSync: isManager && !isArchived && needsSync,
      needsSync,
      needsRelink,
    };
  },
});

export const projectHandoverPackCommands = [
  projectHandoverPackGenerateDraft,
  projectHandoverPackUpdate,
  projectHandoverPackApprove,
  projectHandoverPackPublishToPortal,
  projectHandoverPackSaveRetroToWiki,
  projectHandoverPackLinkEsign,
  projectHandoverPackSyncEsign,
] as const;

export const projectHandoverPackQueries = [
  projectHandoverPackList,
  projectHandoverPackGet,
  projectHandoverPackVyClientSummarySource,
  projectHandoverPackVyRetrospectiveSource,
  projectHandoverPackEsignStatus,
] as const;
