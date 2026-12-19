// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for Wave 32B Slice 3 (#10331):
// Metered @Vy Missing-Docs Reminder Drafter (projects.portal.doc_request.reminder_source).
//
// Hard Negative Boundary:
// - Reads ONLY allowlisted client-safe metadata from ludy_projects.project, ludy_projects.portal_link,
//   ludy_projects.portal_document_request, and AI status from loadProjectsAiMeta.
// - NEVER selects token hashes, allowed emails, blob storage keys, file digests, uploader email hashes,
//   uploader names, uploaded file names, or any financial / internal comms / notes / unshared task tables.
import { sql } from 'kysely';
import { z } from 'zod';
import { vietnamToday, zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, assertNotArchived, loadProject } from './shared.ts';

const REMINDER_ITEMS_LIMIT = 30;

const portalLinkNotFound = () =>
  new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');

export interface ProjectPortalDocReminderSourceItem {
  id: string;
  portalLinkId: string;
  portalLabel: string;
  title: string;
  description: string | null;
  dueOn: string | null;
  status: 'requested' | 'reupload_requested';
  reuploadNote: string | null;
  isOverdue: boolean;
}

export interface ProjectPortalDocReminderSource {
  projectId: string;
  portalLinkId: string | null;
  portalLabel: string | null;
  projectName: string;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  missingCount: number;
  overdueCount: number;
  reuploadCount: number;
  items: ProjectPortalDocReminderSourceItem[];
}

export const projectPortalDocRequestReminderSource = defineQuery({
  name: 'projects.portal.doc_request.reminder_source',
  input: z.strictObject({
    projectId: zId,
    portalLinkId: zId.optional(),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalDocReminderSource> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    assertNotArchived(project);

    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    if (!aiAllowed) {
      return {
        projectId: project.id,
        portalLinkId: input.portalLinkId ?? null,
        portalLabel: null,
        projectName: '',
        todayVn: vietnamToday(new Date()),
        aiAllowed: false,
        aiStopped: false,
        aiBudgetSpent: false,
        missingCount: 0,
        overdueCount: 0,
        reuploadCount: 0,
        items: [],
      };
    }

    const nowIso = new Date().toISOString();

    if (input.portalLinkId) {
      const linkRes = await sql<{
        id: string;
        label: string;
        revoked_at: Date | string | null;
        expires_at: Date | string;
      }>`
        SELECT
          pl.id,
          pl.label,
          pl.revoked_at,
          pl.expires_at
        FROM ludy_projects.portal_link pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.project_id = ${project.id}::uuid
          AND pl.id = ${input.portalLinkId}::uuid
        LIMIT 1`.execute(ctx.trx);

      const link = linkRes.rows[0];
      if (!link) throw portalLinkNotFound();

      const meta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
      const isLive = link.revoked_at === null && new Date(link.expires_at).getTime() > Date.now();
      if (!isLive) {
        return {
          projectId: project.id,
          portalLinkId: link.id,
          portalLabel: link.label,
          projectName: project.name,
          todayVn: meta.todayVn,
          aiAllowed: true,
          aiStopped: meta.aiStopped,
          aiBudgetSpent: meta.aiBudgetSpent,
          missingCount: 0,
          overdueCount: 0,
          reuploadCount: 0,
          items: [],
        };
      }

      const [countsRes, itemsRes] = await Promise.all([
        sql<{
          missing_count: number;
          overdue_count: number;
          reupload_count: number;
        }>`
          SELECT
            pg_catalog.count(*)::int AS missing_count,
            pg_catalog.count(*) FILTER (
              WHERE pdr.due_on IS NOT NULL AND pdr.due_on < ${meta.todayVn}::date
            )::int AS overdue_count,
            pg_catalog.count(*) FILTER (
              WHERE pdr.status = 'reupload_requested'
            )::int AS reupload_count
          FROM ludy_projects.portal_document_request pdr
          WHERE pdr.org_id = ${ctx.orgId}::uuid
            AND pdr.project_id = ${project.id}::uuid
            AND pdr.portal_link_id = ${link.id}::uuid
            AND pdr.status IN ('requested', 'reupload_requested')`.execute(ctx.trx),
        sql<{
          id: string;
          portal_link_id: string;
          title: string;
          description: string | null;
          due_on: string | null;
          status: 'requested' | 'reupload_requested';
          reupload_note: string | null;
        }>`
          SELECT
            pdr.id,
            pdr.portal_link_id,
            pdr.title,
            pdr.description,
            pdr.due_on::text AS due_on,
            pdr.status,
            pdr.reupload_note
          FROM ludy_projects.portal_document_request pdr
          WHERE pdr.org_id = ${ctx.orgId}::uuid
            AND pdr.project_id = ${project.id}::uuid
            AND pdr.portal_link_id = ${link.id}::uuid
            AND pdr.status IN ('requested', 'reupload_requested')
          ORDER BY
            CASE WHEN pdr.due_on IS NOT NULL AND pdr.due_on < ${meta.todayVn}::date THEN 0 ELSE 1 END ASC,
            CASE WHEN pdr.status = 'reupload_requested' THEN 0 ELSE 1 END ASC,
            pdr.due_on ASC NULLS LAST,
            pdr.created_at ASC,
            pdr.id ASC
          LIMIT ${REMINDER_ITEMS_LIMIT}`.execute(ctx.trx),
      ]);

      const counts = countsRes.rows[0];
      return {
        projectId: project.id,
        portalLinkId: link.id,
        portalLabel: link.label,
        projectName: project.name,
        todayVn: meta.todayVn,
        aiAllowed: true,
        aiStopped: meta.aiStopped,
        aiBudgetSpent: meta.aiBudgetSpent,
        missingCount: Number(counts?.missing_count ?? 0),
        overdueCount: Number(counts?.overdue_count ?? 0),
        reuploadCount: Number(counts?.reupload_count ?? 0),
        items: itemsRes.rows.map((r) => ({
          id: r.id,
          portalLinkId: r.portal_link_id,
          portalLabel: link.label,
          title: r.title,
          description: r.description,
          dueOn: r.due_on,
          status: r.status,
          reuploadNote: r.reupload_note,
          isOverdue: r.due_on !== null && r.due_on < meta.todayVn,
        })),
      };
    }

    const [meta, liveLinksRes] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      sql<{ id: string; label: string }>`
        SELECT pl.id, pl.label
        FROM ludy_projects.portal_link pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.project_id = ${project.id}::uuid
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${nowIso}::timestamptz
        ORDER BY pl.created_at DESC, pl.id ASC
        LIMIT 50`.execute(ctx.trx),
    ]);

    if (liveLinksRes.rows.length === 0) {
      return {
        projectId: project.id,
        portalLinkId: null,
        portalLabel: null,
        projectName: project.name,
        todayVn: meta.todayVn,
        aiAllowed: true,
        aiStopped: meta.aiStopped,
        aiBudgetSpent: meta.aiBudgetSpent,
        missingCount: 0,
        overdueCount: 0,
        reuploadCount: 0,
        items: [],
      };
    }

    const liveLinkIds = liveLinksRes.rows.map((l) => l.id);
    const labelByLinkId = new Map(liveLinksRes.rows.map((l) => [l.id, l.label]));

    const [countsRes, itemsRes] = await Promise.all([
      sql<{
        missing_count: number;
        overdue_count: number;
        reupload_count: number;
        distinct_link_count: number;
      }>`
        SELECT
          pg_catalog.count(*)::int AS missing_count,
          pg_catalog.count(*) FILTER (
            WHERE pdr.due_on IS NOT NULL AND pdr.due_on < ${meta.todayVn}::date
          )::int AS overdue_count,
          pg_catalog.count(*) FILTER (
            WHERE pdr.status = 'reupload_requested'
          )::int AS reupload_count,
          pg_catalog.count(DISTINCT pdr.portal_link_id)::int AS distinct_link_count
        FROM ludy_projects.portal_document_request pdr
        WHERE pdr.org_id = ${ctx.orgId}::uuid
          AND pdr.project_id = ${project.id}::uuid
          AND pdr.portal_link_id = ANY(${liveLinkIds}::uuid[])
          AND pdr.status IN ('requested', 'reupload_requested')`.execute(ctx.trx),
      sql<{
        id: string;
        portal_link_id: string;
        title: string;
        description: string | null;
        due_on: string | null;
        status: 'requested' | 'reupload_requested';
        reupload_note: string | null;
      }>`
        SELECT
          pdr.id,
          pdr.portal_link_id,
          pdr.title,
          pdr.description,
          pdr.due_on::text AS due_on,
          pdr.status,
          pdr.reupload_note
        FROM ludy_projects.portal_document_request pdr
        WHERE pdr.org_id = ${ctx.orgId}::uuid
          AND pdr.project_id = ${project.id}::uuid
          AND pdr.portal_link_id = ANY(${liveLinkIds}::uuid[])
          AND pdr.status IN ('requested', 'reupload_requested')
        ORDER BY
          CASE WHEN pdr.due_on IS NOT NULL AND pdr.due_on < ${meta.todayVn}::date THEN 0 ELSE 1 END ASC,
          CASE WHEN pdr.status = 'reupload_requested' THEN 0 ELSE 1 END ASC,
          pdr.due_on ASC NULLS LAST,
          pdr.created_at ASC,
          pdr.id ASC
        LIMIT ${REMINDER_ITEMS_LIMIT}`.execute(ctx.trx),
    ]);

    const counts = countsRes.rows[0];
    const items: ProjectPortalDocReminderSourceItem[] = itemsRes.rows.map((r) => ({
      id: r.id,
      portalLinkId: r.portal_link_id,
      portalLabel: labelByLinkId.get(r.portal_link_id) ?? '',
      title: r.title,
      description: r.description,
      dueOn: r.due_on,
      status: r.status,
      reuploadNote: r.reupload_note,
      isOverdue: r.due_on !== null && r.due_on < meta.todayVn,
    }));

    const distinctLinkCount = Number(counts?.distinct_link_count ?? 0);
    const singleLinkId =
      distinctLinkCount === 1
        ? (items[0]?.portalLinkId ?? null)
        : distinctLinkCount === 0 && liveLinksRes.rows.length === 1
          ? (liveLinksRes.rows[0]?.id ?? null)
          : null;

    return {
      projectId: project.id,
      portalLinkId: singleLinkId,
      portalLabel: singleLinkId ? (labelByLinkId.get(singleLinkId) ?? null) : null,
      projectName: project.name,
      todayVn: meta.todayVn,
      aiAllowed: true,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      missingCount: Number(counts?.missing_count ?? 0),
      overdueCount: Number(counts?.overdue_count ?? 0),
      reuploadCount: Number(counts?.reupload_count ?? 0),
      items,
    };
  },
});

export const projectPortalDocReminderQueries = [projectPortalDocRequestReminderSource] as const;
