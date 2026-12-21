// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36B Slice 3 (#11179): Read-only, client-safe source query for metered @Vy
// Omnichannel Approval-Reminder & Portal-Update Drafter
// ('projects.portal.notification.vy_draft_source').
//
// Hard Negative Boundary:
// - Human writer RBAC gate (access: WRITERS + assertHumanUser + loadProject + assertNotArchived).
// - Enforces active (non-revoked, non-expired) portal_link scoped to (org_id, project_id).
// - Allowlists ONLY client-safe shared portal facts:
//     * deliverable_approval: shared portal_task client_title (or non-meeting task title) & due_on
//     * change_order: sent project_change_order code/title/schedule_delta_days (+ amount_delta ONLY for managers)
//     * doc_request: missing portal_document_request title/due_on/status/reupload_note
//     * milestone_payment: accepted/billed project_milestone name/due_on (+ remaining/billed amounts ONLY for managers)
//     * portal_update: published portal_update title/published_at
// - Non-manager callers ALWAYS have monetary values redacted (amountDelta/billedAmount/remainingAmount/currency = null,
//   moneyRedacted = true).
// - NEVER selects internal costs, margins, labor rates, project_expense, time_entry, retro notes,
//   private tasks, notes/wiki, raw portal token_hash, allowed_emails, uploader_email_hash, or party emails/phones.
import { sql } from 'kysely';
import {
  zPortalNotificationVyDraftInput,
  type PortalNotificationChannelContract,
  type PortalNotificationTargetKindContract,
  type PortalNotificationVyLocale,
  type PortalNotificationVyTone,
  type ProjectBudgetCurrency,
} from '@ludy/kernel-contract';
import { Decimal, money, toMoney } from '@ludy/l10n-vn';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  WRITERS,
  assertNotArchived,
  canManageProject,
  loadProject,
  type Trx,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const TITLE_MAX = 180;
const NOTE_MAX = 240;
const RELATED_ITEMS_LIMIT = 5;
const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface PortalNotificationVyDraftSourceItem {
  title: string;
  dueOn: string | null;
  statusTag: string | null;
}

export interface PortalNotificationVyDraftSource {
  projectId: string;
  projectName: string;
  portalLinkId: string;
  portalLabel: string;
  targetKind: PortalNotificationTargetKindContract;
  targetId: string | null;
  channel: PortalNotificationChannelContract;
  tone: PortalNotificationVyTone;
  locale: PortalNotificationVyLocale;
  todayVn: string;
  isManager: boolean;
  moneyRedacted: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  itemTitle: string | null;
  itemCode: string | null;
  dueOn: string | null;
  publishedOn: string | null;
  statusTag: string | null;
  reuploadNote: string | null;
  currency: ProjectBudgetCurrency | null;
  amountDelta: string | null;
  billedAmount: string | null;
  collectedAmount: string | null;
  remainingAmount: string | null;
  scheduleDeltaDays: number | null;
  pendingCount: number;
  relatedItems: PortalNotificationVyDraftSourceItem[];
}

function clampSingleLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max);
}

function toBudgetCurrency(raw: string | null | undefined): ProjectBudgetCurrency {
  if (raw === 'USD' || raw === 'EUR') return raw;
  return 'VND';
}

const VN_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function normalizeIsoDate(raw: Date | string | null | undefined): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    return raw.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

function normalizeVnTimestampDate(raw: Date | string | null | undefined): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    return VN_DATE_FMT.format(raw);
  }
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return VN_DATE_FMT.format(parsed);
  }
  return normalizeIsoDate(s);
}

function taskFromMeetingRef(sourceRef: unknown): boolean {
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  const { type, via } = sourceRef as { type?: unknown; via?: unknown };
  return (
    (typeof type === 'string' && type.startsWith('meetings.')) ||
    (typeof via === 'string' && via.startsWith('meetings.'))
  );
}

async function taskNeedsClientTitle(trx: Trx, orgId: string, sourceRef: unknown): Promise<boolean> {
  if (taskFromMeetingRef(sourceRef)) return true;
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  const { type, id } = sourceRef as { type?: unknown; id?: unknown };
  if (type !== 'projects.roadmap_item' || typeof id !== 'string' || !UUID_TEXT_RE.test(id)) {
    return false;
  }
  const signal = await trx
    .selectFrom('ludy_projects.roadmap_signal')
    .select('id')
    .where('org_id', '=', orgId)
    .where('roadmap_item_id', '=', id)
    .where('source_type', '=', 'meetings.meeting')
    .limit(1)
    .executeTakeFirst();
  return signal !== undefined;
}

export const projectPortalNotificationVyDraftSource = defineQuery({
  name: 'projects.portal.notification.vy_draft_source',
  input: zPortalNotificationVyDraftInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<PortalNotificationVyDraftSource> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ thành viên con người mới soạn được lời nhắc thông báo cổng khách hàng',
      );
    }

    const userId = ctx.actor.userId;
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const tone: PortalNotificationVyTone = input.tone ?? 'polite';
    const locale: PortalNotificationVyLocale = input.locale ?? 'vi';

    // Select ONLY allowlisted portal_link columns (never token_hash or allowed_emails).
    const link = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(['id', 'label', 'show_due_date', 'revoked_at', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.portalLinkId)
      .executeTakeFirst();
    if (!link) {
      throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
    }
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }
    if (new Date(link.expires_at).getTime() <= Date.now()) {
      throw new DomainError('PORTAL_LINK_EXPIRED', 409, 'Liên kết cổng khách hàng đã hết hạn');
    }

    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    const base: PortalNotificationVyDraftSource = {
      projectId: project.id,
      projectName: clampSingleLine(project.name, TITLE_MAX),
      portalLinkId: link.id,
      portalLabel: clampSingleLine(link.label, TITLE_MAX),
      targetKind: input.targetKind,
      targetId: input.targetId ?? null,
      channel: input.channel,
      tone,
      locale,
      todayVn: aiMeta.todayVn,
      isManager,
      moneyRedacted: !isManager,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      itemTitle: null,
      itemCode: null,
      dueOn: null,
      publishedOn: null,
      statusTag: null,
      reuploadNote: null,
      currency: null,
      amountDelta: null,
      billedAmount: null,
      collectedAmount: null,
      remainingAmount: null,
      scheduleDeltaDays: null,
      pendingCount: 0,
      relatedItems: [],
    };

    if (input.targetKind === 'deliverable_approval') {
      const showDueDate = Boolean(link.show_due_date);
      if (input.targetId) {
        const { rows } = await sql<{
          id: string;
          client_title: string | null;
          approval_required: boolean;
          task_title: string;
          due_on: string | null;
          source_ref: unknown;
          latest_verdict: 'approved' | 'changes_requested' | null;
          latest_resolution_status: 'open' | 'resolved' | null;
        }>`
          SELECT
            pt.id,
            pt.client_title,
            pt.approval_required,
            t.title AS task_title,
            CASE
              WHEN ${showDueDate}::boolean AND t.due IS NOT NULL
                THEN pg_catalog.to_char(t.due AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
              ELSE NULL
            END AS due_on,
            t.source_ref,
            latest_fb.verdict AS latest_verdict,
            latest_fb.resolution_status AS latest_resolution_status
          FROM ludy_projects.portal_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id AND t.id = pt.task_id
          LEFT JOIN LATERAL (
            SELECT pf.verdict, pf.resolution_status
            FROM ludy_projects.portal_feedback pf
            WHERE pf.org_id = pt.org_id
              AND pf.portal_link_id = pt.portal_link_id
              AND pf.portal_task_id = pt.id
              AND pf.verdict IN ('approved', 'changes_requested')
            ORDER BY pf.created_at DESC, pf.id DESC
            LIMIT 1
          ) latest_fb ON true
          WHERE pt.org_id = ${ctx.orgId}::uuid
            AND pt.project_id = ${project.id}::uuid
            AND pt.portal_link_id = ${link.id}::uuid
            AND pt.id = ${input.targetId}::uuid
          LIMIT 1
        `.execute(ctx.trx);
        const row = rows[0];
        if (!row) {
          throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy hạng mục cổng khách hàng');
        }
        const cleanClientTitle = clampSingleLine(row.client_title, TITLE_MAX);
        if (!cleanClientTitle && (await taskNeedsClientTitle(ctx.trx, ctx.orgId, row.source_ref))) {
          throw new DomainError(
            'PORTAL_CLIENT_TITLE_REQUIRED',
            422,
            'Hạng mục có nguồn từ cuộc họp cần đặt tiêu đề hiển thị cho khách hàng trước khi soạn thông báo',
          );
        }
        const approvalRequired = Boolean(row.approval_required);
        let statusTag: 'pending_approval' | 'approved' | 'changes_requested' | 'not_required';
        let pendingCount: number;
        if (!approvalRequired) {
          statusTag = 'not_required';
          pendingCount = 0;
        } else if (row.latest_verdict === 'approved') {
          statusTag = 'approved';
          pendingCount = 0;
        } else if (
          row.latest_verdict === 'changes_requested' &&
          row.latest_resolution_status !== 'resolved'
        ) {
          statusTag = 'changes_requested';
          pendingCount = 0;
        } else {
          statusTag = 'pending_approval';
          pendingCount = 1;
        }
        base.itemTitle = cleanClientTitle || clampSingleLine(row.task_title, TITLE_MAX);
        base.dueOn = normalizeIsoDate(row.due_on);
        base.statusTag = statusTag;
        base.pendingCount = pendingCount;
        return base;
      }

      const { rows } = await sql<{
        client_title: string | null;
        task_title: string;
        due_on: string | null;
        source_ref: unknown;
        has_meeting_roadmap_signal: boolean;
      }>`
        SELECT
          pt.client_title,
          t.title AS task_title,
          CASE
            WHEN ${showDueDate}::boolean AND t.due IS NOT NULL
              THEN pg_catalog.to_char(t.due AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
            ELSE NULL
          END AS due_on,
          t.source_ref,
          (
            t.source_ref->>'type' = 'projects.roadmap_item'
            AND (t.source_ref->>'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.roadmap_signal rs
              WHERE rs.org_id = pt.org_id
                AND rs.roadmap_item_id = (t.source_ref->>'id')::uuid
                AND rs.source_type = 'meetings.meeting'
            )
          ) AS has_meeting_roadmap_signal
        FROM ludy_projects.portal_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND pt.portal_link_id = ${link.id}::uuid
          AND pt.approval_required = true
          AND NOT COALESCE((
            SELECT (
              pf.verdict = 'approved'
              OR (pf.verdict = 'changes_requested' AND pf.resolution_status <> 'resolved')
            )
            FROM ludy_projects.portal_feedback pf
            WHERE pf.org_id = pt.org_id
              AND pf.portal_link_id = pt.portal_link_id
              AND pf.portal_task_id = pt.id
              AND pf.verdict IN ('approved', 'changes_requested')
            ORDER BY pf.created_at DESC, pf.id DESC
            LIMIT 1
          ), false)
        ORDER BY t.due ASC NULLS LAST, pt.sort_order ASC, pt.id ASC
        LIMIT ${RELATED_ITEMS_LIMIT}
      `.execute(ctx.trx);

      const safeItems: PortalNotificationVyDraftSourceItem[] = [];
      for (const r of rows) {
        const cleanClientTitle = clampSingleLine(r.client_title, TITLE_MAX);
        if (!cleanClientTitle && (taskFromMeetingRef(r.source_ref) || r.has_meeting_roadmap_signal)) {
          continue;
        }
        const title = cleanClientTitle || clampSingleLine(r.task_title, TITLE_MAX);
        if (!title) continue;
        safeItems.push({
          title,
          dueOn: normalizeIsoDate(r.due_on),
          statusTag: 'pending_approval',
        });
      }
      base.relatedItems = safeItems;
      base.pendingCount = safeItems.length;
      if (safeItems[0]) {
        base.itemTitle = safeItems[0].title;
        base.dueOn = safeItems[0].dueOn;
        base.statusTag = 'pending_approval';
      }
      return base;
    }

    if (input.targetKind === 'change_order') {
      const currency = toBudgetCurrency(project.budget_currency);
      if (input.targetId) {
        const row = await ctx.trx
          .selectFrom('ludy_projects.project_change_order')
          .select([
            'id',
            'code',
            'title',
            'amount_delta',
            'schedule_delta_days',
            'status',
            'portal_link_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', input.targetId)
          .where('status', '=', 'sent')
          .executeTakeFirst();
        if (!row || (row.portal_link_id !== null && row.portal_link_id !== link.id)) {
          throw new DomainError(
            'PORTAL_TARGET_NOT_FOUND',
            404,
            'Không tìm thấy phụ lục thay đổi đã gửi trên cổng khách hàng',
          );
        }
        base.itemTitle = clampSingleLine(row.title, TITLE_MAX);
        base.itemCode = clampSingleLine(row.code, 40) || null;
        base.statusTag = row.status;
        base.scheduleDeltaDays = Number(row.schedule_delta_days ?? 0);
        base.pendingCount = 1;
        if (isManager) {
          const deltaDec = money(row.amount_delta ?? '0');
          if (!deltaDec.isZero()) {
            base.amountDelta = toMoney(deltaDec);
            base.currency = currency;
          }
        }
        return base;
      }

      const rows = await ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select(['code', 'title', 'amount_delta', 'schedule_delta_days', 'status', 'portal_link_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('status', '=', 'sent')
        .where((eb) => eb.or([eb('portal_link_id', 'is', null), eb('portal_link_id', '=', link.id)]))
        .orderBy('created_at', 'desc')
        .limit(RELATED_ITEMS_LIMIT)
        .execute();

      base.relatedItems = rows.map((r) => ({
        title: clampSingleLine(r.title, TITLE_MAX),
        dueOn: null,
        statusTag: r.status,
      }));
      base.pendingCount = rows.length;
      if (rows[0]) {
        base.itemTitle = clampSingleLine(rows[0].title, TITLE_MAX);
        base.itemCode = clampSingleLine(rows[0].code, 40) || null;
        base.statusTag = rows[0].status;
        base.scheduleDeltaDays = Number(rows[0].schedule_delta_days ?? 0);
        if (isManager) {
          const deltaDec = money(rows[0].amount_delta ?? '0');
          if (!deltaDec.isZero()) {
            base.amountDelta = toMoney(deltaDec);
            base.currency = currency;
          }
        }
      }
      return base;
    }

    if (input.targetKind === 'doc_request') {
      if (input.targetId) {
        const row = await ctx.trx
          .selectFrom('ludy_projects.portal_document_request')
          .select(['id', 'title', 'due_on', 'status', 'reupload_note'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('portal_link_id', '=', link.id)
          .where('id', '=', input.targetId)
          .where('status', 'in', ['requested', 'reupload_requested'])
          .executeTakeFirst();
        if (!row) {
          throw new DomainError(
            'PORTAL_TARGET_NOT_FOUND',
            404,
            'Không tìm thấy yêu cầu tài liệu đang chờ trên cổng khách hàng',
          );
        }
        base.itemTitle = clampSingleLine(row.title, TITLE_MAX);
        base.dueOn = normalizeIsoDate(row.due_on);
        base.statusTag = row.status;
        base.reuploadNote = row.reupload_note ? clampSingleLine(row.reupload_note, NOTE_MAX) || null : null;
        base.pendingCount = 1;
        return base;
      }

      const rows = await ctx.trx
        .selectFrom('ludy_projects.portal_document_request')
        .select(['title', 'due_on', 'status', 'reupload_note'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('portal_link_id', '=', link.id)
        .where('status', 'in', ['requested', 'reupload_requested'])
        .orderBy('due_on', 'asc')
        .limit(RELATED_ITEMS_LIMIT)
        .execute();

      base.relatedItems = rows.map((r) => ({
        title: clampSingleLine(r.title, TITLE_MAX),
        dueOn: normalizeIsoDate(r.due_on),
        statusTag: r.status,
      }));
      base.pendingCount = rows.length;
      if (rows[0]) {
        base.itemTitle = clampSingleLine(rows[0].title, TITLE_MAX);
        base.dueOn = normalizeIsoDate(rows[0].due_on);
        base.statusTag = rows[0].status;
        base.reuploadNote = rows[0].reupload_note
          ? clampSingleLine(rows[0].reupload_note, NOTE_MAX) || null
          : null;
      }
      return base;
    }

    if (input.targetKind === 'milestone_payment') {
      if (input.targetId) {
        const row = await ctx.trx
          .selectFrom('ludy_projects.project_milestone')
          .select([
            'id',
            'name',
            'status',
            'billing_status',
            'billing_currency',
            'billing_due_on',
            'billable_amount',
            'billed_amount',
            'collected_amount',
            'accepted_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', input.targetId)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy cột mốc thanh toán');
        }
        base.itemTitle = clampSingleLine(row.name, TITLE_MAX);
        base.dueOn = normalizeIsoDate(row.billing_due_on);
        base.statusTag = row.billing_status;
        const billedDec = money(row.billed_amount ?? row.billable_amount ?? '0');
        const collectedDec = money(row.collected_amount ?? '0');
        const diff = billedDec.minus(collectedDec);
        const remainingDec = diff.gt(0) ? diff : new Decimal(0);
        const stillDue = row.billing_status !== 'collected' && remainingDec.gt(0);
        base.pendingCount = stillDue ? 1 : 0;
        if (isManager) {
          if (billedDec.gt(0)) base.billedAmount = toMoney(billedDec);
          if (collectedDec.gt(0)) base.collectedAmount = toMoney(collectedDec);
          if (billedDec.gt(0) || collectedDec.gt(0)) {
            base.remainingAmount = toMoney(remainingDec);
            base.currency = toBudgetCurrency(row.billing_currency);
          }
        }
        return base;
      }

      const rows = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select([
          'name',
          'status',
          'billing_status',
          'billing_currency',
          'billing_due_on',
          'billable_amount',
          'billed_amount',
          'collected_amount',
          'accepted_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('billing_status', '<>', 'collected')
        .where((eb) =>
          eb.or([
            eb('accepted_at', 'is not', null),
            eb('billing_status', 'in', ['invoiced', 'partially_collected']),
          ]),
        )
        .where(
          sql<boolean>`COALESCE(billed_amount, billable_amount, 0) > COALESCE(collected_amount, 0)`,
        )
        .orderBy('billing_due_on', 'asc')
        .limit(RELATED_ITEMS_LIMIT)
        .execute();

      base.relatedItems = rows.map((r) => ({
        title: clampSingleLine(r.name, TITLE_MAX),
        dueOn: normalizeIsoDate(r.billing_due_on),
        statusTag: r.billing_status,
      }));
      base.pendingCount = rows.length;
      if (rows[0]) {
        base.itemTitle = clampSingleLine(rows[0].name, TITLE_MAX);
        base.dueOn = normalizeIsoDate(rows[0].billing_due_on);
        base.statusTag = rows[0].billing_status;
        if (isManager) {
          const billedDec = money(rows[0].billed_amount ?? rows[0].billable_amount ?? '0');
          const collectedDec = money(rows[0].collected_amount ?? '0');
          const diff = billedDec.minus(collectedDec);
          const remainingDec = diff.gt(0) ? diff : new Decimal(0);
          if (billedDec.gt(0)) base.billedAmount = toMoney(billedDec);
          if (collectedDec.gt(0)) base.collectedAmount = toMoney(collectedDec);
          if (billedDec.gt(0) || collectedDec.gt(0)) {
            base.remainingAmount = toMoney(remainingDec);
            base.currency = toBudgetCurrency(rows[0].billing_currency);
          }
        }
      }
      return base;
    }

    // targetKind === 'portal_update' (strictly status = 'published')
    if (input.targetId) {
      const row = await ctx.trx
        .selectFrom('ludy_projects.portal_update')
        .select(['id', 'title', 'status', 'published_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('portal_link_id', '=', link.id)
        .where('id', '=', input.targetId)
        .where('status', '=', 'published')
        .executeTakeFirst();
      if (!row) {
        throw new DomainError(
          'PORTAL_TARGET_NOT_FOUND',
          404,
          'Không tìm thấy cập nhật cổng khách hàng đã xuất bản',
        );
      }
      base.itemTitle = clampSingleLine(row.title, TITLE_MAX);
      base.publishedOn = normalizeVnTimestampDate(row.published_at);
      base.statusTag = 'published';
      base.pendingCount = 1;
      return base;
    }

    const rows = await ctx.trx
      .selectFrom('ludy_projects.portal_update')
      .select(['title', 'published_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('portal_link_id', '=', link.id)
      .where('status', '=', 'published')
      .orderBy('published_at', 'desc')
      .limit(RELATED_ITEMS_LIMIT)
      .execute();

    base.relatedItems = rows.map((r) => ({
      title: clampSingleLine(r.title, TITLE_MAX),
      dueOn: normalizeVnTimestampDate(r.published_at),
      statusTag: 'published',
    }));
    base.pendingCount = rows.length;
    if (rows[0]) {
      base.itemTitle = clampSingleLine(rows[0].title, TITLE_MAX);
      base.publishedOn = normalizeVnTimestampDate(rows[0].published_at);
      base.statusTag = 'published';
    }
    return base;
  },
});

export const projectPortalNotificationDraftQueries = [projectPortalNotificationVyDraftSource] as const;
