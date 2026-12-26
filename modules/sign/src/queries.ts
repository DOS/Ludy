import { isSimulatedSandboxAnchorReceipt } from './anchor.ts';
import { buildAuditCertificateAnchorLines } from './sealing.ts';
// SPDX-License-Identifier: AGPL-3.0-only
// Read queries and cryptographic envelope verification for eSign Slice 1a (#3323).
// All reads execute inside QueryContext with org_id isolation and never expose signing_token or signing_otp secrets.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_ENVELOPE_STATUSES,
  SIGN_SOURCE_KINDS,
  type MemberRole,
  type SignEnvelopeStatus,
  type SignSealStatus,
} from '@ludy/db';
import {
  SIGN_BY_SOURCE_MAX,
  SIGN_ENVELOPE_SEARCH_MAX,
  SIGN_FIELD_RESPONSES_COLUMNS_MAX,
  SIGN_FIELD_RESPONSES_ENVELOPES_MAX,
  SIGN_RESPONSE_FIELD_TYPES,
  SIGN_SIGNER_DIRECTORY_LIMIT_DEFAULT,
  evaluateSignPricingTable,
  extractSignFormulaReferences,
  parseSignPricingTableComputed,
  sanitizeSignSellerContact,
  vietnamToday,
  zId,
  zSignDrafterRenderPdfInput,
  zSignEnvelopeEngagementInput,
  zSignEnvelopeFieldResponsesInput,
  zSignFollowupRenderPdfInput,
  zSignPricingTableConfig,
  zSignPricingTableSelection,
  zSignSignerDirectoryInput,
  type SignDrafterRenderPdfResult,
  type SignEnvelopeBySourceItem,
  type SignEnvelopeEngagementPageItem,
  type SignEnvelopeEngagementResult,
  type SignEnvelopeEngagementSignerItem,
  type SignEnvelopeFieldResponsesResult,
  type SignEnvelopeLineageNode,
  type SignEnvelopeLineageResult,
  type SignEnvelopeRecipientSummary,
  type SignFieldResponseCell,
  type SignFieldResponseColumn,
  type SignFieldResponseRow,
  type SignFieldResponseSigner,
  type SignResponseFieldType,
  type SignSignerDirectoryResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { listEnvelopeApprovalStepsWithNames, signApprovalQueries } from './approval.ts';
import { signBrandingQueries } from './branding.ts';
import { signClauseSnippetQueries } from './clause-snippets.ts';
import { computeRecipientInitials, signFolderQueries } from './folders.ts';
import { signMessagingQueries } from './messaging.ts';
import { signSealConfigQueries } from './seal-config.ts';
import { signTemplateCatalogQueries } from './template-catalog.ts';
import { signReminderQueries } from './reminders.ts';
import { signSignalQueries } from './signals.ts';
import { signApiKeyQueries } from './api-keys.ts';
import {
  relationshipToFollowupTemplateKind,
  renderFollowupContractPdf,
  renderStarterContractPdf,
} from './contract-drafter.ts';
import { formatEnvelopeDeposit, signDepositQueries } from './deposit.ts';
import { signInstallmentQueries } from './installments.ts';
import { signChangeRequestQueries } from './change-requests.ts';
import { signPostSealQueries } from './post-seal.ts';
import { signCommentQueries } from './comments.ts';
import { signDocxConvertQueries } from './docx-convert.ts';
import { signDriveImportQueries } from './drive-import.ts';
import { signDossierQueries } from './dossier.ts';
import { signEnvelopeDocumentQueries } from './envelope-documents.ts';
import { signMcpQueries } from './mcp.ts';
import type { SigningEventChainRow } from './events.ts';
import { parseEventPayload, verifyEventChain } from './events.ts';
import { formatSafeAnchorExplorerUrl, verifyAnchorMerkleProof } from './anchor.ts';
import {
  applyEnvelopeVisibilityFilter,
  assertCanAccessEnvelopeRow,
  canAccessEnvelopeRow,
  isHrPrivilegedRole,
} from './hr-visibility.ts';
import {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanActOnMeetingMinutesEnvelope,
  currentMeetingMinutesRevision,
  isMinutesEnvelopeStale,
} from './meeting-visibility.ts';
import type { SignFieldForSeal, SignSignerForSeal } from './sealing.ts';
import { SIGN_PRE_EXPIRY_REMIND_MAIL_SOURCE } from './sign-mail.ts';
import { SIGN_WRITERS,
  assertEnvelopeDraftUnlocked,
  isDirectLinkEnvelopeInTrx,
  isErasedMinutesEnvelope,
  parseDetectedTags,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  parsePageDimensions,
  parseSharedSummary,
  resolvePrimaryEnvelopeDocMap, type SignQueryList } from './shared.ts';
import { signVaultQueries } from './vault.ts';
import { signPageTextQueries } from './page-text.ts';
import { signPartyBriefQueries } from './party-brief-summary.ts';
import { SIGN_STUCK_VIEWED_MS, signPulseQueries } from './pulse.ts';
import { signAnalyticsQueries } from './analytics.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
  }
}

function assertSystem(ctx: QueryContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can run this query');
  }
}

const isoOrNull = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

const dateOrNull = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
};

export const envelopeList = defineQuery({
  name: 'sign.envelope.list',
  input: z.strictObject({
    status: z.enum(SIGN_ENVELOPE_STATUSES).optional(),
    sourceKind: z.enum(SIGN_SOURCE_KINDS).optional(),
    folderId: zId.optional(),
    unfiled: z.boolean().optional(),
    starredOnly: z.boolean().optional(),
    stuckViewed48h: z.boolean().optional(),
    search: z.string().max(SIGN_ENVELOPE_SEARCH_MAX).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).max(10_000).optional(),
  }),
  access: READERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const offset = input.offset ?? 0;
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    if (input.starredOnly === true && actorUserId === null) {
      return { items: [], totalCount: 0, hasMore: false };
    }

    const trimmedSearch = input.search?.trim() ?? '';
    const escapedSearch =
      trimmedSearch.length > 0 ? `%${trimmedSearch.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;

    const buildFilteredBase = () => {
      let base = ctx.trx.selectFrom('ludy_sign.envelope').where('org_id', '=', ctx.orgId);
      if (input.status !== undefined) base = base.where('status', '=', input.status);
      if (input.sourceKind !== undefined) base = base.where('source_kind', '=', input.sourceKind);
      base = applyEnvelopeVisibilityFilter(base, ctx);
      base = applyMeetingMinutesVisibilityFilter(base, ctx);
      if (input.folderId !== undefined) {
        const folderId = input.folderId;
        base = base.where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_sign.envelope_folder as ef')
              .select(sql`1`.as('one'))
              .where('ef.org_id', '=', ctx.orgId)
              .whereRef('ef.envelope_id', '=', 'ludy_sign.envelope.id')
              .where('ef.folder_id', '=', folderId),
          ),
        );
      }
      if (input.unfiled === true) {
        base = base.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('ludy_sign.envelope_folder as ef')
                .select(sql`1`.as('one'))
                .where('ef.org_id', '=', ctx.orgId)
                .whereRef('ef.envelope_id', '=', 'ludy_sign.envelope.id'),
            ),
          ),
        );
      }
      if (input.starredOnly === true && actorUserId !== null) {
        base = base.where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_sign.envelope_star as es')
              .select(sql`1`.as('one'))
              .where('es.org_id', '=', ctx.orgId)
              .where('es.user_id', '=', actorUserId)
              .whereRef('es.envelope_id', '=', 'ludy_sign.envelope.id'),
          ),
        );
      }
      if (input.stuckViewed48h === true) {
        const stuckCutoff = new Date(Date.now() - SIGN_STUCK_VIEWED_MS);
        base = base
          .where('status', 'in', ['sent', 'in_progress'])
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('ludy_sign.signer as st')
                .select(sql`1`.as('one'))
                .where('st.org_id', '=', ctx.orgId)
                .whereRef('st.envelope_id', '=', 'ludy_sign.envelope.id')
                .where('st.signer_role', '!=', 'cc')
                .where('st.status', '=', 'viewed')
                .where('st.viewed_at', 'is not', null)
                .where('st.viewed_at', '<=', stuckCutoff),
            ),
          );
      }
      if (escapedSearch !== null) {
        base = base.where(sql<boolean>`title ILIKE ${escapedSearch} ESCAPE '\\'`);
      }
      return base;
    };

    const [countRow, rows] = await Promise.all([
      buildFilteredBase()
        .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
        .executeTakeFirst(),
      buildFilteredBase()
        .select([
          'id',
          'title',
          'status',
          'routing_mode',
          'source_kind',
          'source_id',
          'parent_envelope_id',
          'relationship_kind',
          'source_file_id',
          'inspect_status',
          'seal_status',
          'certificate_code',
          'page_count',
          'expires_at',
          'auto_remind_before_expiry',
          'sent_at',
          'completed_at',
          'declined_at',
          'decline_acknowledged_at',
          'voided_at',
          'expired_at',
          'approval_mode',
          'approval_status',
          'approval_round',
          'scheduled_send_at',
          'version',
          'created_by',
          'created_at',
          'updated_at',
        ])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .offset(offset)
        .execute(),
    ]);
    const totalCount = Number(countRow?.cnt ?? 0);
    if (totalCount === 0 || rows.length === 0) {
      return { items: [], totalCount, hasMore: false };
    }

    const hasMore = offset + rows.length < totalCount;
    const envelopeIds = rows.map((r) => r.id);

    const [profileResult, signerRows, folderRows, starRows, primaryDocs, pendingStepRows] = await Promise.all([
      actorUserId !== null
        ? sql<{ email: string | null }>`
            SELECT email FROM ludy_kernel.member_profiles(${[actorUserId]}::uuid[])
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [] as Array<{ email: string | null }> }),
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['id', 'envelope_id', 'name', 'status', 'email', 'signer_role', 'routing_order', 'viewed_at', 'signed_at'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('signer_role', '!=', 'cc')
        .orderBy('routing_order', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_folder as ef')
        .innerJoin('ludy_sign.folder as f', (join) =>
          join.onRef('f.org_id', '=', 'ef.org_id').onRef('f.id', '=', 'ef.folder_id'),
        )
        .select(['ef.envelope_id', 'f.id as folder_id', 'f.name as folder_name'])
        .where('ef.org_id', '=', ctx.orgId)
        .where('ef.envelope_id', 'in', envelopeIds)
        .execute(),
      actorUserId !== null
        ? ctx.trx
            .selectFrom('ludy_sign.envelope_star')
            .select(['envelope_id'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', '=', actorUserId)
            .where('envelope_id', 'in', envelopeIds)
            .execute()
        : Promise.resolve([] as Array<{ envelope_id: string }>),
      resolvePrimaryEnvelopeDocMap(ctx.trx, ctx.orgId, envelopeIds),
      actorUserId !== null
        ? ctx.trx
            .selectFrom('ludy_sign.envelope_approval_step')
            .select(['envelope_id', 'round'])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', 'in', envelopeIds)
            .where('approver_user_id', '=', actorUserId)
            .where('status', '=', 'pending')
            .where('round', '>', 0)
            .execute()
        : Promise.resolve([] as Array<{ envelope_id: string; round: number }>),
    ]);

    const actorEmail = profileResult.rows[0]?.email?.trim().toLowerCase() ?? null;

    const summaryByEnvelope = new Map<string, { total: number; signed: number; awaitingMe: boolean }>();
    const recipientsByEnvelope = new Map<string, SignEnvelopeRecipientSummary[]>();
    for (const signer of signerRows) {
      let entry = summaryByEnvelope.get(signer.envelope_id);
      if (!entry) {
        entry = { total: 0, signed: 0, awaitingMe: false };
        summaryByEnvelope.set(signer.envelope_id, entry);
      }
      entry.total += 1;
      if (signer.status === 'signed') {
        entry.signed += 1;
      }
      if (
        actorEmail !== null &&
        (signer.status === 'pending' || signer.status === 'viewed') &&
        signer.email !== null &&
        signer.email.trim().toLowerCase() === actorEmail
      ) {
        entry.awaitingMe = true;
      }
      let recipients = recipientsByEnvelope.get(signer.envelope_id);
      if (!recipients) {
        recipients = [];
        recipientsByEnvelope.set(signer.envelope_id, recipients);
      }
      recipients.push({
        displayName: signer.name,
        initials: computeRecipientInitials(signer.name),
        status: signer.status,
        signerRole: signer.signer_role === 'approver' ? 'approver' : 'signer',
        viewedAt: isoOrNull(signer.viewed_at),
        signedAt: isoOrNull(signer.signed_at),
      });
    }

    const folderByEnvelope = new Map(
      folderRows.map((fr) => [fr.envelope_id, { folderId: fr.folder_id, folderName: fr.folder_name }]),
    );

    const starredSet = new Set<string>();
    for (const sr of starRows) {
      starredSet.add(sr.envelope_id);
    }

    const waitingForMyApprovalSet = new Set<string>();
    if (pendingStepRows.length > 0) {
      const roundByEnv = new Map(rows.map((r) => [r.id, r.approval_round]));
      for (const st of pendingStepRows) {
        if (roundByEnv.get(st.envelope_id) === st.round) {
          waitingForMyApprovalSet.add(st.envelope_id);
        }
      }
    }

    return {
      items: rows.map((r) => {
        const counts = summaryByEnvelope.get(r.id);
        const primaryDoc = primaryDocs.get(r.id);
        const folderInfo = folderByEnvelope.get(r.id);
        const envelopeActive = r.status === 'sent' || r.status === 'in_progress';
        return {
          id: r.id,
          title: r.title,
          status: r.status,
          routingMode: r.routing_mode,
          sourceKind: r.source_kind,
          sourceId: r.source_id,
          parentEnvelopeId: r.parent_envelope_id ?? null,
          relationshipKind: r.relationship_kind ?? null,
          sourceFileId: primaryDoc?.fileId ?? r.source_file_id,
          inspectStatus: r.inspect_status,
          sealStatus: r.seal_status,
          certificateCode: r.certificate_code,
          pageCount: r.page_count,
          expiresAt: isoOrNull(r.expires_at),
          autoRemindBeforeExpiry: r.auto_remind_before_expiry,
          sentAt: isoOrNull(r.sent_at),
          completedAt: isoOrNull(r.completed_at),
          declinedAt: isoOrNull(r.declined_at),
          declineAcknowledgedAt: isoOrNull(r.decline_acknowledged_at),
          voidedAt: isoOrNull(r.voided_at),
          expiredAt: isoOrNull(r.expired_at),
          version: r.version,
          createdBy: r.created_by,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
          approvalMode: r.approval_mode,
          approvalStatus: r.approval_status,
          approvalRound: r.approval_round,
          waitingForMyApproval: r.status === 'draft' && r.approval_status === 'pending' && waitingForMyApprovalSet.has(r.id),
          scheduledSendAt: r.status === 'draft' ? isoOrNull(r.scheduled_send_at) : null,
          signerSummary: {
            total: counts?.total ?? 0,
            signed: counts?.signed ?? 0,
            waitingForMe: Boolean(envelopeActive && counts?.awaitingMe),
          },
          folderId: folderInfo?.folderId ?? null,
          folderName: folderInfo?.folderName ?? null,
          starred: starredSet.has(r.id),
          recipients: recipientsByEnvelope.get(r.id) ?? [],
        };
      }),
      totalCount,
      hasMore,
    };
  },
});

export interface SourceEnvelopeCandidate {
  id: string;
  title: string;
  status: SignEnvelopeStatus;
  source_id: string | null;
  seal_status: SignSealStatus | null;
  certificate_code: string | null;
  completed_at: Date | string | null;
  // Only a meeting-minutes envelope has one (#4532).
  source_revision?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

// For a meeting-minutes envelope (#4532): the revision of the published minutes now, per meeting (null where the caller cannot read them).
export interface MinutesRanking {
  currentRevisions: ReadonlyMap<string, string | null>;
}

// Stale as shown to the member: made for other minutes than the published ones. A signed envelope from before the server kept a revision ('legacy') is a legal record whose minutes were never
// compared, so it is not called stale (its download stays on the meeting screen); an unsigned legacy one is, and is made again.
function envelopeStale(row: Pick<SourceEnvelopeCandidate, 'status' | 'source_revision'>, current: string | null): boolean {
  if (row.status === 'completed' && row.source_revision === 'legacy') return false;
  return isMinutesEnvelopeStale(row.source_revision, current);
}

// Lower is shown first. An envelope for the current minutes comes before one for older minutes; among those, a signed (completed) one before one in flight before a draft, so a
// newer draft never pushes a signed envelope of the current minutes off the meeting screen. An envelope for older minutes that a newer one replaced does not hide it (otherwise the
// recorder, shown a stale signed envelope, would start another draft every time the meeting screen offered it).
function minutesRank(row: SourceEnvelopeCandidate, ranking: MinutesRanking): number {
  const stale = envelopeStale(row, row.source_id ? (ranking.currentRevisions.get(row.source_id) ?? null) : null);
  const settled = row.status === 'completed' ? 0 : row.status === 'sent' || row.status === 'in_progress' ? 1 : 2;
  return (stale ? 3 : 0) + settled;
}

function envelopePriorityCompare(a: SourceEnvelopeCandidate, b: SourceEnvelopeCandidate, minutes?: MinutesRanking): number {
  const aVoided = a.status === 'voided' ? 1 : 0;
  const bVoided = b.status === 'voided' ? 1 : 0;
  if (aVoided !== bVoided) return aVoided - bVoided;
  if (minutes) {
    const rankDiff = minutesRank(a, minutes) - minutesRank(b, minutes);
    if (rankDiff !== 0) return rankDiff;
  }
  const createdDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  if (createdDiff !== 0) return createdDiff;
  const updatedDiff = new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  if (updatedDiff !== 0) return updatedDiff;
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
}

// Selects the latest non-voided envelope (or latest overall if only voided exist) per requested sourceId. For meeting minutes, `minutes` ranks them first as described at minutesRank.
export function selectLatestEnvelopesBySource<T extends SourceEnvelopeCandidate>(
  rows: readonly T[],
  orderedSourceIds: readonly string[],
  minutes?: MinutesRanking,
): T[] {
  const bestBySource = new Map<string, T>();
  for (const row of rows) {
    if (!row.source_id) continue;
    const current = bestBySource.get(row.source_id);
    if (!current || envelopePriorityCompare(row, current, minutes) < 0) {
      bestBySource.set(row.source_id, row);
    }
  }
  const selected: T[] = [];
  const seen = new Set<string>();
  for (const sourceId of orderedSourceIds) {
    if (seen.has(sourceId)) continue;
    seen.add(sourceId);
    const match = bestBySource.get(sourceId);
    if (match) selected.push(match);
  }
  return selected;
}

export const envelopeBySource = defineQuery({
  name: 'sign.envelope.by_source',
  input: z.strictObject({
    sourceKind: z.enum(SIGN_SOURCE_KINDS),
    sourceIds: z.array(zId).min(1).max(SIGN_BY_SOURCE_MAX),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<{ items: SignEnvelopeBySourceItem[] }> => {
    assertUser(ctx);
    if (input.sourceKind === 'standalone') {
      return { items: [] };
    }
    const uniqueSourceIds = [...new Set(input.sourceIds)];
    let q = ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'seal_status',
        'sealed_file_id',
        'certificate_code',
        'completed_at',
        'created_by',
        'created_at',
        'updated_at',
        'source_revision',
        // Effective Doc 1 source PDF SHA-256: prefer packet Doc 1 so document swaps/reorders and revisions are reflected (#9292).
        sql<string | null>`COALESCE((SELECT ed.source_sha256 FROM ludy_sign.envelope_document ed WHERE ed.org_id = ludy_sign.envelope.org_id AND ed.envelope_id = ludy_sign.envelope.id ORDER BY ed.doc_index ASC, ed.id ASC LIMIT 1), ludy_sign.envelope.source_sha256)`.as('source_sha256'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('source_kind', '=', input.sourceKind)
      .where('source_id', 'is not', null)
      .where('source_id', 'in', uniqueSourceIds);
    if (input.sourceKind === 'hr_contract' && !isHrPrivilegedRole(ctx.role)) {
      const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
      if (!userId) return { items: [] };
      q = q.where('created_by', '=', userId);
    }
    if (input.sourceKind === 'meeting_minutes') {
      q = applyMeetingMinutesVisibilityFilter(q, ctx);
    }
    const rawRows = await q.execute();
    const rows = rawRows.filter((r) =>
      canAccessEnvelopeRow(ctx, {
        source_kind: r.source_kind ?? input.sourceKind,
        created_by: r.created_by ?? '',
      }),
    );

    // Meeting minutes: the database's revision of the published minutes now, per meeting, to tell which envelopes were made for older minutes (#4532).
    const currentRevisions = new Map<string, string | null>();
    if (input.sourceKind === 'meeting_minutes') {
      for (const sourceId of new Set(rows.map((r) => r.source_id).filter((id): id is string => id !== null))) {
        currentRevisions.set(sourceId, await currentMeetingMinutesRevision(ctx, sourceId));
      }
    }
    const selected = selectLatestEnvelopesBySource(rows, uniqueSourceIds, input.sourceKind === 'meeting_minutes' ? { currentRevisions } : undefined);
    if (selected.length === 0) {
      return { items: [] };
    }

    const signerRows = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['envelope_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where(
        'envelope_id',
        'in',
        selected.map((r) => r.id),
      )
      .where('signer_role', '!=', 'cc')
      .execute();

    const countsByEnvelope = new Map<string, { total: number; signed: number }>();
    for (const signer of signerRows) {
      let entry = countsByEnvelope.get(signer.envelope_id);
      if (!entry) {
        entry = { total: 0, signed: 0 };
        countsByEnvelope.set(signer.envelope_id, entry);
      }
      entry.total += 1;
      if (signer.status === 'signed') {
        entry.signed += 1;
      }
    }

    return {
      items: selected.map((r) => {
        const counts = countsByEnvelope.get(r.id);
        return {
          sourceId: r.source_id as string,
          envelopeId: r.id,
          title: r.title,
          status: r.status,
          sealStatus: r.seal_status,
          sealedFileId: r.sealed_file_id ?? null,
          certificateCode: r.certificate_code,
          completedAt: isoOrNull(r.completed_at),
          signerCount: counts?.total ?? 0,
          signedCount: counts?.signed ?? 0,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
          ...(r.source_sha256 !== undefined ? { sourceSha256: r.source_sha256 } : {}),
          // Made for other minutes than the published ones: decided here from the revision the database stored, never from the title.
          ...(input.sourceKind === 'meeting_minutes'
            ? { stale: envelopeStale(r, currentRevisions.get(r.source_id as string) ?? null) }
            : {}),
        };
      }),
    };
  },
});

export const envelopeGet = defineQuery({
  name: 'sign.envelope.get',
  input: z.strictObject({ envelopeId: zId }),
  access: READERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const [signers, fields, docRows, depositRow, isDirectLink, approvalSteps, createdEventRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select([
          'id',
          'envelope_id',
          'role_key',
          'user_id',
          'routing_order',
          'signer_role',
          'role_label',
          'name',
          'email',
          'phone',
          'delivery_mode',
          'require_email_otp',
          'passcode_hash',
          'passcode_hint',
          'status',
          'token_last_reminded_at',
          'pre_expiry_reminded_at',
          'auto_reminder_count',
          'last_auto_reminded_at',
          'viewed_at',
          'signed_at',
          'declined_at',
          'decline_reason',
          'otp_verified_at',
          'signature_kind',
          'consent_accepted_at',
          'delegated_from_name',
          'delegated_from_email',
          'delegation_reason',
          'delegation_count',
          'created_at',
          'updated_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.field as f')
        .leftJoin('ludy_sign.envelope_document as d', (join) =>
          join
            .onRef('d.org_id', '=', 'f.org_id')
            .onRef('d.envelope_id', '=', 'f.envelope_id')
            .onRef('d.id', '=', 'f.document_id'),
        )
        .select([
          'f.id',
          'f.envelope_id',
          'f.document_id',
          'f.signer_id',
          'f.field_type',
          'f.page_number',
          'f.x_norm',
          'f.y_norm',
          'f.w_norm',
          'f.h_norm',
          'f.label',
          'f.required',
          'f.proposed_by_ai',
          'f.font_size_pt',
          'f.options_json',
          'f.field_key',
          'f.condition_json',
          'f.formula_json',
          'f.validation_json',
          'f.value_text',
          'f.value_checked',
          'f.attachment_file_id',
          'f.attachment_filename',
          'f.attachment_content_type',
          'f.attachment_size_bytes',
          'f.attachment_sha256',
          'f.filled_at',
          'f.created_at',
          'f.updated_at',
        ])
        .where('f.org_id', '=', ctx.orgId)
        .where('f.envelope_id', '=', env.id)
        .orderBy(sql`COALESCE(d.doc_index, 0)`, 'asc')
        .orderBy('f.page_number', 'asc')
        .orderBy('f.created_at', 'asc')
        .orderBy('f.id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_document as ed')
        .innerJoin('ludy_kernel.file as f', (join) =>
          join.onRef('f.org_id', '=', 'ed.org_id').onRef('f.id', '=', 'ed.file_id'),
        )
        .select([
          'ed.id',
          'ed.doc_index',
          'ed.title',
          'ed.file_id',
          'ed.source_sha256',
          'ed.inspect_status',
          'ed.inspect_error',
          'ed.page_count',
          'ed.page_dimensions_json',
          'ed.detected_tags_json',
          'ed.packet_role',
          'ed.created_at',
          'ed.updated_at',
          'f.size_bytes',
        ])
        .where('ed.org_id', '=', ctx.orgId)
        .where('ed.envelope_id', '=', env.id)
        .orderBy('ed.doc_index', 'asc')
        .orderBy('ed.id', 'asc')
        .execute(),
      env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes'
        ? Promise.resolve(undefined)
        : ctx.trx
            .selectFrom('ludy_sign.envelope_deposit')
            .selectAll()
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', '=', env.id)
            .executeTakeFirst(),
      isDirectLinkEnvelopeInTrx(ctx.trx, ctx.orgId, env.id, env.direct_link_id),
      listEnvelopeApprovalStepsWithNames(ctx.trx, ctx.orgId, env.id),
      ctx.trx
        .selectFrom('ludy_sign.signing_event')
        .select(['payload_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('event_type', '=', 'envelope_created')
        .orderBy('seq', 'asc')
        .limit(1)
        .executeTakeFirst(),
    ]);

    const remindedSignerIds = signers
      .filter((s) => s.pre_expiry_reminded_at !== null)
      .map((s) => s.id);
    const [mailRows, baseFile] = await Promise.all([
      remindedSignerIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_kernel.mail_message')
            .select(['source_id', 'status'])
            .where('org_id', '=', ctx.orgId)
            .where('source', '=', SIGN_PRE_EXPIRY_REMIND_MAIL_SOURCE)
            .where('source_id', 'in', remindedSignerIds)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([] as Array<{ source_id: string | null; status: string }>),
      docRows.length === 0 && env.source_file_id
        ? ctx.trx
            .selectFrom('ludy_kernel.file')
            .select(['size_bytes'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', env.source_file_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const preExpiryMailStatusBySigner = new Map<string, string>();
    for (const m of mailRows) {
      if (m.source_id && !preExpiryMailStatusBySigner.has(m.source_id)) {
        preExpiryMailStatusBySigner.set(m.source_id, m.status);
      }
    }

    const documents =
      docRows.length > 0
        ? docRows.map((d) => ({
            id: d.id,
            docIndex: d.doc_index,
            title: d.title,
            fileId: d.file_id,
            sourceSha256: d.source_sha256,
            inspectStatus: d.inspect_status,
            inspectError: d.inspect_error,
            pageCount: d.page_count,
            pageDimensions: parsePageDimensions(d.page_dimensions_json),
            detectedTags: parseDetectedTags(d.detected_tags_json, d.page_count),
            sizeBytes: Number.isFinite(Number(d.size_bytes)) ? Number(d.size_bytes) : null,
            packetRole:
              d.packet_role === 'intro_deck'
                ? ('intro_deck' as const)
                : d.packet_role === 'appendix'
                  ? ('appendix' as const)
                  : ('contract' as const),
            createdAt: new Date(d.created_at).toISOString(),
            updatedAt: new Date(d.updated_at).toISOString(),
          }))
        : [
            {
              id: null,
              docIndex: 1,
              title: env.title,
              fileId: env.source_file_id,
              sourceSha256: env.source_sha256,
              inspectStatus: env.inspect_status,
              inspectError: env.inspect_error,
              pageCount: env.page_count,
              pageDimensions: parsePageDimensions(env.page_dimensions_json),
              detectedTags: parseDetectedTags(env.detected_tags_json, env.page_count),
              sizeBytes: baseFile && Number.isFinite(Number(baseFile.size_bytes)) ? Number(baseFile.size_bytes) : null,
              packetRole: 'contract' as const,
              createdAt: new Date(env.created_at).toISOString(),
              updatedAt: new Date(env.updated_at).toISOString(),
            },
          ];

    const createdEventPayload =
      createdEventRow?.payload_json && typeof createdEventRow.payload_json === 'object'
        ? (createdEventRow.payload_json as Record<string, unknown>)
        : null;
    const directIntakePairs = parseJsonStringRecord(createdEventPayload?.intakeValues);
    const directIntakeValues =
      directIntakePairs.length > 0
        ? Object.fromEntries(directIntakePairs.map((pair) => [pair.key, pair.value]))
        : null;

    return {
      envelope: {
        id: env.id,
        title: env.title,
        subject: env.subject,
        message: env.message,
        status: env.status,
        routingMode: env.routing_mode,
        allowDelegation: env.allow_delegation,
        sourceKind: env.source_kind,
        sourceId: env.source_id,
        isDirectLink,
        ...(directIntakeValues ? { directIntakeValues } : {}),
        parentEnvelopeId: env.parent_envelope_id ?? null,
        relationshipKind: env.relationship_kind ?? null,
        sourceFileId: docRows[0]?.file_id ?? env.source_file_id,
        sourceSha256: docRows[0]?.source_sha256 ?? env.source_sha256,
        inspectStatus: env.inspect_status,
        inspectError: env.inspect_error,
        pageCount: env.page_count,
        pageDimensions: parsePageDimensions(env.page_dimensions_json),
        detectedTags: parseDetectedTags(env.detected_tags_json, env.page_count),
        shareSummaryWithSigners: Boolean(env.share_summary_with_signers),
        sharedSummary: parseSharedSummary(env.shared_summary_json, docRows[0]?.page_count ?? env.page_count),
        sellerContact: sanitizeSignSellerContact(env.seller_contact_json),
        sealedFileId: env.sealed_file_id,
        sealedSha256: env.sealed_sha256,
        sealStatus: env.seal_status,
        certificateFileId: env.certificate_file_id,
        certificateSha256: env.certificate_sha256,
        certificateCode: env.certificate_code,
        expiresAt: isoOrNull(env.expires_at),
        autoRemindBeforeExpiry: env.auto_remind_before_expiry,
        autoRemindCadenceEnabled: env.auto_remind_cadence_enabled,
        reminderFirstDays: env.reminder_first_days,
        reminderRepeatDays: env.reminder_repeat_days,
        reminderMaxCount: env.reminder_max_count,
        reminderCustomNote: env.reminder_custom_note,
        sentAt: isoOrNull(env.sent_at),
        completedAt: isoOrNull(env.completed_at),
        declinedAt: isoOrNull(env.declined_at),
        declineAcknowledgedAt: isoOrNull(env.decline_acknowledged_at),
        voidedAt: isoOrNull(env.voided_at),
        voidedBy: env.voided_by,
        voidReason: env.void_reason,
        expiredAt: isoOrNull(env.expired_at),
        version: env.version,
        createdBy: env.created_by,
        createdAt: new Date(env.created_at).toISOString(),
        updatedAt: new Date(env.updated_at).toISOString(),
        approvalMode: env.approval_mode,
        approvalStatus: env.approval_status,
        approvalRound: env.approval_round,
        approvalContentHash: env.approval_content_hash,
        approvalRequestedAt: isoOrNull(env.approval_requested_at),
        approvalRequestedBy: env.approval_requested_by,
        approvalDecidedAt: isoOrNull(env.approval_decided_at),
        approvalSteps,
        scheduledSendAt: env.status === 'draft' ? isoOrNull(env.scheduled_send_at) : null,
        scheduledBy: env.status === 'draft' ? env.scheduled_by : null,
      },
      signers: signers.map((s) => ({
        id: s.id,
        roleKey: s.role_key ?? null,
        routingOrder: s.routing_order,
        signerRole: s.signer_role,
        roleLabel: s.role_label,
        name: s.name,
        email: s.email,
        phone: s.phone,
        userId: s.user_id ?? null,
        deliveryMode: s.delivery_mode,
        requireEmailOtp: s.require_email_otp,
        hasPasscode: s.passcode_hash !== null,
        passcodeHint: s.passcode_hint ?? null,
        status: s.status,
        tokenLastRemindedAt: isoOrNull(s.token_last_reminded_at),
        preExpiryRemindedAt: isoOrNull(s.pre_expiry_reminded_at),
        autoReminderCount: s.auto_reminder_count,
        lastAutoRemindedAt: isoOrNull(s.last_auto_reminded_at),
        preExpiryRemindStatus:
          (preExpiryMailStatusBySigner.get(s.id) as
            | 'queued'
            | 'sending'
            | 'sent'
            | 'delivered'
            | 'bounced'
            | 'complained'
            | 'suppressed'
            | 'failed'
            | 'ambiguous'
            | undefined) ?? null,
        viewedAt: isoOrNull(s.viewed_at),
        signedAt: isoOrNull(s.signed_at),
        declinedAt: isoOrNull(s.declined_at),
        declineReason: s.decline_reason,
        otpVerifiedAt: isoOrNull(s.otp_verified_at),
        signatureKind: s.signature_kind,
        consentAcceptedAt: isoOrNull(s.consent_accepted_at),
        delegatedFromName: s.delegated_from_name,
        delegatedFromEmail: s.delegated_from_email,
        delegationReason: s.delegation_reason,
        delegationCount: s.delegation_count,
        createdAt: new Date(s.created_at).toISOString(),
        updatedAt: new Date(s.updated_at).toISOString(),
      })),
      fields: fields.map((f) => ({
        id: f.id,
        documentId: f.document_id ?? null,
        signerId: f.signer_id,
        fieldKey: f.field_key ?? null,
        fieldType: f.field_type,
        pageNumber: f.page_number,
        xNorm: Number(f.x_norm),
        yNorm: Number(f.y_norm),
        wNorm: Number(f.w_norm),
        hNorm: Number(f.h_norm),
        label: f.label,
        required: f.required,
        proposedByAi: f.proposed_by_ai,
        fontSizePt: f.font_size_pt,
        options: parseFieldOptions(f.options_json),
        condition: parseFieldCondition(f.condition_json),
        formula: parseFieldFormula(f.formula_json),
        validation: parseFieldValidation(f.validation_json),
        valueText: f.value_text,
        valueChecked: f.value_checked,
        attachmentFileId: f.attachment_file_id,
        attachmentFilename: f.attachment_filename,
        attachmentContentType: f.attachment_content_type,
        attachmentSizeBytes: f.attachment_size_bytes,
        attachmentSha256: f.attachment_sha256,
        filledAt: isoOrNull(f.filled_at),
        createdAt: new Date(f.created_at).toISOString(),
        updatedAt: new Date(f.updated_at).toISOString(),
      })),
      documents,
      deposit: depositRow ? formatEnvelopeDeposit(depositRow) : null,
    };
  },
});

export const envelopeEvents = defineQuery({
  name: 'sign.envelope.events',
  input: z.strictObject({ envelopeId: zId }),
  access: READERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const rows = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('seq', 'asc')
      .execute();

    return {
      envelopeId: env.id,
      events: rows.map((e) => ({
        id: e.id,
        signerId: e.signer_id,
        hostUserId: e.host_user_id ?? null,
        seq: e.seq,
        eventType: e.event_type,
        actorType: e.actor_type,
        actorId: e.actor_id,
        actorLabel: e.actor_label,
        documentSha256: e.document_sha256,
        prevEventHash: e.prev_event_hash,
        eventHash: e.event_hash,
        payload: parseEventPayload(e.payload_json),
        occurredAt: new Date(e.occurred_at).toISOString(),
      })),
    };
  },
});

export const envelopeVerify = defineQuery({
  name: 'sign.envelope.verify',
  input: z.strictObject({ envelopeId: zId }),
  access: READERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
        'seal_status',
        'source_file_id',
        'source_storage_key',
        'source_generation',
        'source_sha256',
        'sealed_file_id',
        'sealed_storage_key',
        'sealed_generation',
        'sealed_sha256',
        'certificate_file_id',
        'certificate_storage_key',
        'certificate_generation',
        'certificate_sha256',
        'certificate_code',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const events = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('seq', 'asc')
      .execute();

    const chain =
      events.length === 0
        ? { valid: false, count: 0, tipHash: null, brokenSeq: null, reason: 'No signing events recorded' }
        : verifyEventChain(events);

    const attachmentFields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['attachment_file_id', 'attachment_content_type', 'attachment_size_bytes', 'attachment_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('attachment_file_id', 'is not', null)
      .execute();

    const packetDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['file_id', 'storage_key', 'generation', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const fileIds = [
      env.source_file_id,
      env.sealed_file_id,
      env.certificate_file_id,
      ...packetDocs.map((d) => d.file_id),
      ...attachmentFields.map((f) => f.attachment_file_id),
    ].filter((id): id is string => id !== null);
    const fileRows = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'source', 'content_type', 'size_bytes', 'storage_key', 'generation', 'sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', fileIds)
      .execute();
    const byId = new Map(fileRows.map((f) => [f.id, f]));

    const srcFile = env.source_file_id ? byId.get(env.source_file_id) : undefined;
    const rootSourceConsistent =
      env.source_file_id !== null &&
      env.source_storage_key !== null &&
      env.source_generation !== null &&
      srcFile !== undefined &&
      srcFile.source === 'sign_document' &&
      srcFile.storage_key === env.source_storage_key &&
      srcFile.generation === env.source_generation &&
      srcFile.sha256 === env.source_sha256;
    const docsConsistent = packetDocs.every((d) => {
      const f = byId.get(d.file_id);
      return (
        f !== undefined &&
        f.source === 'sign_document' &&
        f.storage_key === d.storage_key &&
        f.generation === d.generation &&
        f.sha256 === d.source_sha256
      );
    });
    const sourceConsistent = rootSourceConsistent && docsConsistent;

    const sealedConsistent =
      env.sealed_file_id === null
        ? env.seal_status !== 'sealed'
        : (() => {
            const f = byId.get(env.sealed_file_id);
            return (
              f !== undefined &&
              f.source === 'sign_sealed' &&
              f.storage_key === env.sealed_storage_key &&
              f.generation === env.sealed_generation &&
              f.sha256 === env.sealed_sha256
            );
          })();

    const certConsistent =
      env.certificate_file_id === null
        ? env.seal_status !== 'sealed'
        : (() => {
            const f = byId.get(env.certificate_file_id);
            return (
              f !== undefined &&
              f.source === 'sign_certificate' &&
              f.storage_key === env.certificate_storage_key &&
              f.generation === env.certificate_generation &&
              f.sha256 === env.certificate_sha256
            );
          })();

    const attachmentsConsistent = attachmentFields.every((af) => {
      if (!af.attachment_file_id) return true;
      const f = byId.get(af.attachment_file_id);
      return (
        f !== undefined &&
        f.source === 'sign_attachment' &&
        f.content_type === af.attachment_content_type &&
        Number(f.size_bytes) === af.attachment_size_bytes &&
        f.sha256 === af.attachment_sha256
      );
    });

    const pointersConsistent = sourceConsistent && sealedConsistent && certConsistent && attachmentsConsistent;
    const anchorRow =
      env.sealed_sha256 !== null
        ? await ctx.trx
            .selectFrom('ludy_sign.envelope_anchor_receipt')
            .select([
              'provider_id',
              'provider_kind',
              'status',
              'tx_id',
              'block_ref',
              'merkle_root',
              'merkle_proof_json',
              'anchored_at',
              'explorer_url_template',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', '=', env.id)
            .where('sealed_sha256', '=', env.sealed_sha256)
            .where('provider_kind', '!=', 'none')
            .where('status', '!=', 'skipped')
            .executeTakeFirst()
        : undefined;

    const anchorProofOk =
      anchorRow !== undefined &&
      env.sealed_sha256 !== null &&
      (
        (anchorRow.status !== 'anchored' && anchorRow.status !== 'pending') ||
        verifyAnchorMerkleProof(env.sealed_sha256, anchorRow.merkle_proof_json, anchorRow.merkle_root)
      );

    const isSimulated = anchorRow ? isSimulatedSandboxAnchorReceipt({ providerId: anchorRow.provider_id, txId: anchorRow.tx_id }) : false;

    const anchorReceipt =
      anchorRow && anchorProofOk && !isSimulated
        ? {
            providerId: anchorRow.provider_id,
            providerKind: anchorRow.provider_kind as any,
            status: anchorRow.status,
            txId: anchorRow.tx_id,
            blockRef: anchorRow.block_ref,
            merkleRoot: anchorRow.merkle_root,
            anchoredAt: anchorRow.anchored_at ? new Date(anchorRow.anchored_at).toISOString() : null,
            explorerUrl: formatSafeAnchorExplorerUrl(anchorRow.explorer_url_template, anchorRow.tx_id),
            anchorLines: anchorRow.status === 'anchored' && anchorRow.provider_kind !== 'none' ? buildAuditCertificateAnchorLines({
              status: anchorRow.status,
              providerId: anchorRow.provider_id,
              providerKind: anchorRow.provider_kind as any,
              txId: anchorRow.tx_id,
              blockRef: anchorRow.block_ref,
              merkleRoot: anchorRow.merkle_root,
              anchoredAtIso: anchorRow.anchored_at ? new Date(anchorRow.anchored_at).toISOString() : null,
              explorerUrl: formatSafeAnchorExplorerUrl(anchorRow.explorer_url_template, anchorRow.tx_id)
            }) : undefined,
          }
        : undefined;

    return {
      envelopeId: env.id,
      status: env.status,
      sealStatus: env.seal_status,
      valid: chain.valid && pointersConsistent,
      eventChain: chain,
      files: {
        sourceSha256: packetDocs[0]?.source_sha256 ?? env.source_sha256,
        sealedSha256: env.sealed_sha256,
        certificateSha256: env.certificate_sha256,
        certificateCode: env.certificate_code,
        pointersConsistent,
      },
      ...(anchorReceipt ? { anchorReceipt } : {}),
    };
  },
});

export interface SignInspectJobDocumentData {
  id: string;
  docIndex: number;
  inspectStatus: string;
  sourceStorageKey: string;
  sourceGeneration: string;
  sourceSha256: string;
}

export interface SignInspectJobData {
  id: string;
  documentId?: string;
  status: string;
  sourceKind?: string;
  inspectStatus: string;
  sourceStorageKey: string;
  sourceGeneration: string;
  sourceSha256: string;
  pendingDocuments?: SignInspectJobDocumentData[];
}

export interface SignSealJobDocument {
  id: string;
  docIndex: number;
  title: string;
  storageKey: string;
  generation: string;
  sourceSha256: string;
  pageCount: number | null;
}

export interface SignSealJobData {
  envelope: {
    id: string;
    title: string;
    status: string;
    sourceStorageKey: string;
    sourceGeneration: string;
    sourceSha256: string;
    pageCount: number | null;
    sealStatus: string | null;
    completedAtIso: string | null;
  };
  documents: SignSealJobDocument[];
  signers: SignSignerForSeal[];
  fields: SignFieldForSeal[];
  events: SigningEventChainRow[];
}

const envelopeInspectJobData = defineQuery({
  name: 'sign.envelope.inspect_job_data',
  input: z.strictObject({ envelopeId: zId, documentId: zId.optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<SignInspectJobData | null> => {
    assertSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'inspect_status',
        'source_storage_key',
        'source_generation',
        'source_sha256',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!row) return null;
    if (input.documentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'inspect_status', 'storage_key', 'generation', 'source_sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!doc) return null;
      return {
        id: row.id,
        documentId: doc.id,
        status: row.status,
        sourceKind: row.source_kind,
        inspectStatus: doc.inspect_status,
        sourceStorageKey: doc.storage_key,
        sourceGeneration: doc.generation,
        sourceSha256: doc.source_sha256,
      };
    }
    if (row.source_storage_key === null || row.source_generation === null) return null;
    const pendingDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'doc_index', 'inspect_status', 'storage_key', 'generation', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('inspect_status', '=', 'pending')
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();
    return {
      id: row.id,
      status: row.status,
      sourceKind: row.source_kind,
      inspectStatus: row.inspect_status,
      sourceStorageKey: row.source_storage_key,
      sourceGeneration: row.source_generation,
      sourceSha256: row.source_sha256,
      ...(pendingDocs.length > 0
        ? {
            pendingDocuments: pendingDocs.map((d) => ({
              id: d.id,
              docIndex: d.doc_index,
              inspectStatus: d.inspect_status,
              sourceStorageKey: d.storage_key,
              sourceGeneration: d.generation,
              sourceSha256: d.source_sha256,
            })),
          }
        : {}),
    };
  },
});

const envelopeSealJobData = defineQuery({
  name: 'sign.envelope.seal_job_data',
  input: z.strictObject({ envelopeId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<SignSealJobData | null> => {
    assertSystem(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_storage_key',
        'source_generation',
        'source_sha256',
        'page_count',
        'seal_status',
        'completed_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (
      !env ||
      env.source_kind === 'external_archived' ||
      env.source_storage_key === null ||
      env.source_generation === null
    ) {
      return null;
    }

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select([
        'id',
        'routing_order',
        'signer_role',
        'role_label',
        'name',
        'email',
        'delivery_mode',
        'require_email_otp',
        'passcode_hash',
        'passcode_hint',
        'status',
        'signed_at',
        'otp_verified_at',
        'signature_kind',
        'signer_ip_hash',
        'delegated_from_name',
        'delegated_from_email',
        'delegation_count',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const documents = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'doc_index', 'title', 'storage_key', 'generation', 'source_sha256', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const fields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select([
        'id',
        'document_id',
        'signer_id',
        'field_type',
        'page_number',
        'x_norm',
        'y_norm',
        'w_norm',
        'h_norm',
        'label',
        'required',
        'font_size_pt',
        'field_key',
        'condition_json',
        'formula_json',
        'value_text',
        'value_checked',
        'signature_png_base64',
        'attachment_file_id',
        'attachment_filename',
        'attachment_sha256',
        'filled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('page_number', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const events = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('seq', 'asc')
      .execute();

    return {
      envelope: {
        id: env.id,
        title: env.title,
        status: env.status,
        sourceStorageKey: env.source_storage_key,
        sourceGeneration: env.source_generation,
        sourceSha256: env.source_sha256,
        pageCount: env.page_count,
        sealStatus: env.seal_status,
        completedAtIso: isoOrNull(env.completed_at),
      },
      documents: documents.map((d) => ({
        id: d.id,
        docIndex: d.doc_index,
        title: d.title,
        storageKey: d.storage_key,
        generation: d.generation,
        sourceSha256: d.source_sha256,
        pageCount: d.page_count,
      })),
      signers,
      fields,
      events,
    };
  },
});

import { signAcceptanceQueries } from './acceptance.ts';
import { signBulkQueries } from './bulk-send.ts';
import { signCaQueries } from './ca.ts';
import { signKycQueries } from './kyc.ts';
import { signInPersonQueries } from './in-person.ts';
import {
  RENEWAL_NOTICE_ALERT_WINDOW_DAYS,
  loadRadarDeposits,
  signObligationQueries,
  summarizeObligationUrgency,
  toObligationRecord,
} from './obligations.ts';
import { Decimal } from '@ludy/l10n-vn';
import { trimDepositDecimalString } from './deposit.ts';
import { signPlaybookQueries } from './playbook.ts';
import { signProfileQueries } from './profiles.ts';
import { signTemplateQueries } from './templates.ts';
import { signToday } from './today-and-reminders.ts';
import { signWebhookQueries } from './webhooks.ts';

export interface SignDiffSourceResult {
  aiStopped: boolean;
}

async function verifySignReadablePdfFile(ctx: QueryContext, fileId: string): Promise<void> {
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'source', 'content_type'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', fileId)
    .executeTakeFirst();
  if (!file) {
    throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Source file not found');
  }
  const { rows } = await sql<{ allowed: boolean }>`
    SELECT ludy_sign.can_read_sign_file(${file.id}::uuid) AS allowed
  `.execute(ctx.trx);
  if (!rows[0]?.allowed) {
    throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Source file not found');
  }
  if (file.source !== 'sign_document') {
    throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Compared file must have source sign_document');
  }
  if (file.content_type !== 'application/pdf') {
    throw new DomainError('SIGN_INVALID_FILE_TYPE', 422, 'Compared file must be application/pdf');
  }
}

const signDiffSource = defineQuery({
  name: 'sign.diff.source',
  input: z.strictObject({
    fileIdV1: zId.optional(),
    fileIdV2: zId.optional(),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<SignDiffSourceResult> => {
    assertUser(ctx);
    if (input.fileIdV1) {
      await verifySignReadablePdfFile(ctx, input.fileIdV1);
    }
    if (input.fileIdV2) {
      await verifySignReadablePdfFile(ctx, input.fileIdV2);
    }
    return {
      aiStopped: await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    };
  },
});

const signDrafterAiSource = defineQuery({
  name: 'sign.drafter.ai_source',
  input: z.strictObject({}),
  access: SIGN_WRITERS,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    assertUser(ctx);
    return {
      aiStopped: await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    };
  },
});

const signDrafterRenderPdf = defineQuery({
  name: 'sign.drafter.render_pdf',
  input: zSignDrafterRenderPdfInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignDrafterRenderPdfResult> => {
    assertUser(ctx);
    const rendered = renderStarterContractPdf(input);
    return {
      title: rendered.title,
      filename: rendered.filename,
      pdfBase64: Buffer.from(rendered.bytes).toString('base64'),
      sha256: rendered.sha256,
      pageCount: rendered.pageCount,
    };
  },
});

const LINEAGE_MAX_ANCESTOR_DEPTH = 20;
const LINEAGE_MAX_DESCENDANTS = 50;

function toLineageNode(
  row: {
    id: string;
    title: string;
    status: SignEnvelopeLineageNode['status'];
    seal_status: SignEnvelopeLineageNode['sealStatus'];
    source_kind: SignEnvelopeLineageNode['sourceKind'];
    parent_envelope_id: string | null;
    relationship_kind: SignEnvelopeLineageNode['relationshipKind'];
    certificate_code: string | null;
    completed_at: Date | string | null;
    created_at: Date | string;
  },
  depth: number,
): SignEnvelopeLineageNode {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    sealStatus: row.seal_status,
    sourceKind: row.source_kind,
    parentEnvelopeId: row.parent_envelope_id,
    relationshipKind: row.relationship_kind,
    certificateCode: row.certificate_code,
    completedAt: isoOrNull(row.completed_at),
    createdAt: new Date(row.created_at).toISOString(),
    depth,
  };
}

const envelopeLineage = defineQuery({
  name: 'sign.envelope.lineage',
  input: z.strictObject({ envelopeId: zId }),
  access: READERS,
  handler: async (ctx, input): Promise<SignEnvelopeLineageResult> => {
    assertUser(ctx);
    const root = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'parent_envelope_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!root) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, root);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, root);

    const visibleEnvelopesQuery = () => {
      let q = ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select([
          'id',
          'title',
          'status',
          'seal_status',
          'source_kind',
          'parent_envelope_id',
          'relationship_kind',
          'certificate_code',
          'completed_at',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId);
      q = applyEnvelopeVisibilityFilter(q, ctx);
      q = applyMeetingMinutesVisibilityFilter(q, ctx);
      return q;
    };

    const { rows: lineageRows } = await sql<{
      direction: 'ancestor' | 'descendant';
      id: string;
      title: string;
      status: SignEnvelopeLineageNode['status'];
      seal_status: SignEnvelopeLineageNode['sealStatus'];
      source_kind: SignEnvelopeLineageNode['sourceKind'];
      parent_envelope_id: string | null;
      relationship_kind: SignEnvelopeLineageNode['relationshipKind'];
      certificate_code: string | null;
      completed_at: Date | string | null;
      created_at: Date | string;
      depth: number;
    }>`
      WITH RECURSIVE
        visible_env AS NOT MATERIALIZED (${visibleEnvelopesQuery()}),
        ancestors(
          id, title, status, seal_status, source_kind, parent_envelope_id,
          relationship_kind, certificate_code, completed_at, created_at,
          depth, path
        ) AS (
          SELECT
            e.id, e.title, e.status, e.seal_status, e.source_kind, e.parent_envelope_id,
            e.relationship_kind, e.certificate_code, e.completed_at, e.created_at,
            -1 AS depth,
            ARRAY[${root.id}::uuid, e.id] AS path
          FROM visible_env AS e
          WHERE ${root.parent_envelope_id}::uuid IS NOT NULL
            AND e.id = ${root.parent_envelope_id}::uuid
            AND e.id <> ${root.id}::uuid
          UNION ALL
          SELECT
            p.id, p.title, p.status, p.seal_status, p.source_kind, p.parent_envelope_id,
            p.relationship_kind, p.certificate_code, p.completed_at, p.created_at,
            a.depth - 1 AS depth,
            a.path || p.id
          FROM ancestors AS a
          INNER JOIN visible_env AS p
            ON p.id = a.parent_envelope_id
          WHERE a.parent_envelope_id IS NOT NULL
            AND a.depth > ${-LINEAGE_MAX_ANCESTOR_DEPTH}
            AND NOT (p.id = ANY(a.path))
        ),
        descendants(
          id, title, status, seal_status, source_kind, parent_envelope_id,
          relationship_kind, certificate_code, completed_at, created_at,
          depth, path
        ) AS (
          SELECT
            c.id, c.title, c.status, c.seal_status, c.source_kind, c.parent_envelope_id,
            c.relationship_kind, c.certificate_code, c.completed_at, c.created_at,
            1 AS depth,
            ARRAY[${root.id}::uuid, c.id] AS path
          FROM visible_env AS c
          WHERE c.parent_envelope_id = ${root.id}::uuid
            AND c.id <> ${root.id}::uuid
          UNION ALL
          SELECT
            c.id, c.title, c.status, c.seal_status, c.source_kind, c.parent_envelope_id,
            c.relationship_kind, c.certificate_code, c.completed_at, c.created_at,
            d.depth + 1 AS depth,
            d.path || c.id
          FROM descendants AS d
          INNER JOIN visible_env AS c
            ON c.parent_envelope_id = d.id
          WHERE d.depth < ${LINEAGE_MAX_DESCENDANTS}
            AND NOT (c.id = ANY(d.path))
        ),
        limited_descendants AS (
          SELECT
            id, title, status, seal_status, source_kind, parent_envelope_id,
            relationship_kind, certificate_code, completed_at, created_at, depth
          FROM descendants
          WHERE id NOT IN (SELECT id FROM ancestors)
          ORDER BY depth ASC, created_at ASC, id ASC
          LIMIT ${LINEAGE_MAX_DESCENDANTS}
        )
      SELECT
        'ancestor'::text AS direction,
        id, title, status, seal_status, source_kind, parent_envelope_id,
        relationship_kind, certificate_code, completed_at, created_at, depth
      FROM ancestors
      UNION ALL
      SELECT
        'descendant'::text AS direction,
        id, title, status, seal_status, source_kind, parent_envelope_id,
        relationship_kind, certificate_code, completed_at, created_at, depth
      FROM limited_descendants
      ORDER BY direction ASC, depth ASC, created_at ASC, id ASC
    `.execute(ctx.trx);

    const ancestors: SignEnvelopeLineageNode[] = [];
    const descendants: SignEnvelopeLineageNode[] = [];
    for (const row of lineageRows) {
      if (row.direction === 'ancestor') {
        ancestors.push(toLineageNode(row, Number(row.depth)));
      } else {
        descendants.push(toLineageNode(row, Number(row.depth)));
      }
    }

    return {
      envelopeId: root.id,
      ancestors,
      descendants,
    };
  },
});

export interface SignFollowupAiSourceResult {
  parentTitle: string;
  parentCertificateCode: string | null;
  parentCompletedAt: string | null;
  counterpartyName: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  contractValue: string | null;
  currency: string;
  parties: Array<{ name: string; email: string | null; roleLabel: string | null }>;
  aiStopped: boolean;
}

async function loadParentEnvelopeForFollowup(ctx: QueryContext, parentEnvelopeId: string) {
  const parent = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'title',
      'status',
      'source_kind',
      'source_id',
      'certificate_code',
      'completed_at',
      'created_by',
      'retained_org_visible',
      'retained_reader_ids',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', parentEnvelopeId)
    .executeTakeFirst();
  if (!parent) {
    throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Parent envelope not found');
  }
  assertCanAccessEnvelopeRow(ctx, parent, 'Parent envelope not found');
  await assertCanAccessMeetingMinutesEnvelopeRow(ctx, parent, 'Parent envelope not found');
  if (parent.source_kind === 'meeting_minutes') {
    throw new DomainError(
      'SIGN_INVALID_PARENT',
      422,
      'Meeting minutes envelopes cannot have contract follow-ups',
    );
  }
  if (parent.status !== 'completed') {
    throw new DomainError(
      'SIGN_INVALID_PARENT',
      409,
      'Follow-up envelopes can only be created from a completed envelope',
    );
  }
  return parent;
}

const signDrafterFollowupSource = defineQuery({
  name: 'sign.drafter.followup_source',
  input: z.strictObject({ parentEnvelopeId: zId }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignFollowupAiSourceResult> => {
    assertUser(ctx);
    const parent = await loadParentEnvelopeForFollowup(ctx, input.parentEnvelopeId);
    const [signers, obligation, aiStopped] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['name', 'email', 'role_label'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(20)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_obligation')
        .select([
          'status',
          'counterparty_name',
          'effective_date',
          'expiry_date',
          'contract_value',
          'currency',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .where('status', '=', 'confirmed')
        .executeTakeFirst(),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);

    return {
      parentTitle: parent.title,
      parentCertificateCode: parent.certificate_code,
      parentCompletedAt: isoOrNull(parent.completed_at),
      counterpartyName: obligation?.counterparty_name ?? null,
      effectiveDate: dateOrNull(obligation?.effective_date),
      expiryDate: dateOrNull(obligation?.expiry_date),
      contractValue: obligation?.contract_value ? String(obligation.contract_value) : null,
      currency: obligation?.currency ?? 'VND',
      parties: signers.map((s) => ({
        name: s.name,
        email: s.email,
        roleLabel: s.role_label,
      })),
      aiStopped,
    };
  },
});

const signDrafterRenderFollowupPdf = defineQuery({
  name: 'sign.drafter.render_followup_pdf',
  input: zSignFollowupRenderPdfInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignDrafterRenderPdfResult> => {
    assertUser(ctx);
    const parent = await loadParentEnvelopeForFollowup(ctx, input.parentEnvelopeId);
    const [tenant, signers] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['name', 'email', 'role_label'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(20)
        .execute(),
    ]);

    const rendered = renderFollowupContractPdf({
      templateKind: relationshipToFollowupTemplateKind(input.relationshipKind),
      title: input.title ?? null,
      parentTitle: parent.title,
      parentCertificateCode: parent.certificate_code,
      parentCompletedAt: isoOrNull(parent.completed_at),
      orgName: tenant?.name ?? 'Ludy Organization',
      parties: signers.map((s) => ({
        name: s.name,
        email: s.email,
        roleLabel: s.role_label,
      })),
      effectiveDate: input.effectiveDate,
      newExpiryDate: input.newExpiryDate ?? null,
      contractValue: input.contractValue ?? null,
      currency: input.currency,
      clauses: input.clauses.map((c) => ({
        heading: c.heading ?? null,
        body: c.body,
      })),
    });

    return {
      title: rendered.title,
      filename: rendered.filename,
      pdfBase64: Buffer.from(rendered.bytes).toString('base64'),
      sha256: rendered.sha256,
      pageCount: rendered.pageCount,
    };
  },
});

export interface SignInviteDraftSource {
  aiStopped: boolean;
  orgName: string;
  docTitle: string | null;
  defaultRoleLabel: string | null;
  hasPasscode: boolean;
  passcodeHint: string | null;
}

export const signAiInviteDraftSource = defineQuery({
  name: 'sign.ai.invite_draft_source',
  input: z.strictObject({
    envelopeId: zId.optional(),
    signerId: zId.optional(),
  }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignInviteDraftSource> => {
    assertUser(ctx);
    const [aiStopped, tenant, brand] = await Promise.all([
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_sign.brand_settings')
        .select(['display_name'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at')
        .orderBy('id')
        .executeTakeFirst(),
    ]);
    const orgName = brand?.display_name?.trim() || tenant?.name?.trim() || 'Ludy';
    if (!input.envelopeId) {
      return {
        aiStopped,
        orgName,
        docTitle: null,
        defaultRoleLabel: null,
        hasPasscode: false,
        passcodeHint: null,
      };
    }
    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!envelope) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, envelope);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, envelope);
    // HR contracts and meeting minutes keep their own rules: no Vy invite
    // draft (and so no title or role label handed to the model) for them,
    // whatever screen asks (#8552 item 8). The web shows the confidential note.
    if (envelope.source_kind === 'hr_contract' || envelope.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN',
        403,
        'Vy invite drafts are not permitted on HR contract or meeting minutes envelopes',
      );
    }

    const targetSigner = input.signerId
      ? await ctx.trx
          .selectFrom('ludy_sign.signer')
          .select(['role_label', 'passcode_hash', 'passcode_hint'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', envelope.id)
          .where('id', '=', input.signerId)
          .executeTakeFirst()
      : await ctx.trx
          .selectFrom('ludy_sign.signer')
          .select(['role_label', 'passcode_hash', 'passcode_hint'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', envelope.id)
          .where('signer_role', '<>', 'cc')
          .orderBy('routing_order', 'asc')
          .orderBy('created_at', 'asc')
          .executeTakeFirst();

    return {
      aiStopped,
      orgName,
      docTitle: envelope.title,
      defaultRoleLabel: targetSigner?.role_label ?? null,
      hasPasscode: targetSigner ? targetSigner.passcode_hash !== null : false,
      passcodeHint: targetSigner?.passcode_hint ?? null,
    };
  },
});

export interface SignIntakeCheckSource {
  aiStopped: boolean;
  mode: 'template' | 'envelope';
  title: string;
  mergeVariables: string[];
  roles: Array<{ roleKey: string; roleLabel: string; signerRole: string }>;
  submittedValues: Array<{ key: string; label: string | null; value: string; isPricingTable?: boolean }>;
}

function parseJsonStringArray(raw: unknown): string[] {
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseJsonStringRecord(raw: unknown): Array<{ key: string; value: string }> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const out: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v !== 'string') continue;
    const key = k.trim();
    const val = v.trim();
    if (!key || !val) continue;
    out.push({ key, value: val });
  }
  return out;
}

const signAiIntakeCheckSource = defineQuery({
  name: 'sign.ai.intake_check_source',
  input: z
    .strictObject({
      templateId: zId.optional(),
      envelopeId: zId.optional(),
    })
    .refine((v) => Boolean(v.templateId) !== Boolean(v.envelopeId), {
      message: 'Provide either templateId or envelopeId',
    }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignIntakeCheckSource> => {
    assertUser(ctx);
    const aiStopped = await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId);

    if (input.templateId) {
      const tpl = await ctx.trx
        .selectFrom('ludy_sign.template')
        .select(['id', 'title', 'merge_variables_json'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId)
        .executeTakeFirst();
      if (!tpl) {
        throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
      }
      const [docRows, roleRows, directLinkRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_sign.template_document')
          .select(['merge_variables_json'])
          .where('org_id', '=', ctx.orgId)
          .where('template_id', '=', tpl.id)
          .orderBy('doc_index', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_sign.template_role')
          .select(['role_key', 'role_label', 'signer_role'])
          .where('org_id', '=', ctx.orgId)
          .where('template_id', '=', tpl.id)
          .orderBy('routing_order', 'asc')
          .execute(),
        sql<{ state: unknown }>`
          SELECT ludy_sign.template_direct_link_state(${tpl.id}::uuid) AS state
        `.execute(ctx.trx),
      ]);
      const unionVars: string[] = [];
      const seen = new Set<string>();
      for (const doc of docRows) {
        for (const v of parseJsonStringArray(doc.merge_variables_json)) {
          if (!seen.has(v)) {
            seen.add(v);
            unionVars.push(v);
          }
        }
      }
      const baseVars = unionVars.length > 0 ? unionVars : parseJsonStringArray(tpl.merge_variables_json);
      const mergeVariables: string[] = [...baseVars];
      const mergeSeen = new Set<string>(mergeVariables);
      const directState = directLinkRows.rows[0]?.state;
      if (directState && typeof directState === 'object') {
        const rawSchema = (directState as Record<string, unknown>).intakeSchema;
        if (Array.isArray(rawSchema)) {
          for (const item of rawSchema) {
            if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).key === 'string') {
              const k = String((item as Record<string, unknown>).key).trim();
              if (k && !mergeSeen.has(k)) {
                mergeSeen.add(k);
                mergeVariables.push(k);
              }
            }
          }
        }
      }
      return {
        aiStopped,
        mode: 'template',
        title: tpl.title,
        mergeVariables,
        roles: roleRows.map((r) => ({
          roleKey: r.role_key,
          roleLabel: r.role_label,
          signerRole: r.signer_role,
        })),
        submittedValues: [],
      };
    }

    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId!)
      .executeTakeFirst();
    if (!envelope) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, envelope);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, envelope);

    const [fieldRows, signerRows, createdEventRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.field')
        .select(['field_key', 'label', 'field_type', 'value_text'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .where('value_text', 'is not', null)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['name', 'role_label', 'signer_role'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .where('signer_role', '<>', 'cc')
        .orderBy('routing_order', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.signing_event')
        .select(['payload_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .where('event_type', '=', 'envelope_created')
        .orderBy('seq', 'asc')
        .limit(1)
        .executeTakeFirst(),
    ]);

    const submittedValues: Array<{ key: string; label: string | null; value: string; isPricingTable?: boolean }> = [];
    const seenSubmittedKeys = new Set<string>();
    const createdPayload =
      createdEventRow?.payload_json && typeof createdEventRow.payload_json === 'object'
        ? (createdEventRow.payload_json as Record<string, unknown>)
        : null;
    for (const pair of parseJsonStringRecord(createdPayload?.intakeValues)) {
      if (!seenSubmittedKeys.has(pair.key)) {
        seenSubmittedKeys.add(pair.key);
        submittedValues.push({ key: pair.key, label: null, value: pair.value });
      }
    }
    for (const pair of parseJsonStringRecord(envelope.pending_merge_values_json)) {
      if (!seenSubmittedKeys.has(pair.key)) {
        seenSubmittedKeys.add(pair.key);
        submittedValues.push({ key: pair.key, label: null, value: pair.value });
      }
    }
    for (const field of fieldRows) {
      const val = field.value_text?.trim() ?? '';
      if (!val) continue;
      if (field.field_type === 'pricing_table') {
        const computed = parseSignPricingTableComputed(val);
        if (computed) {
          submittedValues.push({
            key: field.field_key?.trim() || 'pricing_table',
            label: field.label?.trim() || 'Pricing table',
            value: computed.summaryText,
            isPricingTable: true,
          });
          continue;
        }
      }
      submittedValues.push({
        key: field.field_key?.trim() || field.label?.trim() || field.field_type,
        label: field.label?.trim() || null,
        value: val,
      });
    }
    for (const signer of signerRows) {
      const name = signer.name?.trim() ?? '';
      if (!name) continue;
      submittedValues.push({
        key: 'signer_name',
        label: signer.role_label?.trim() || null,
        value: name,
      });
    }

    return {
      aiStopped,
      mode: 'envelope',
      title: envelope.title,
      mergeVariables: [],
      roles: [],
      submittedValues: submittedValues.slice(0, 40),
    };
  },
});

const signAiFolderSuggestSource = defineQuery({
  name: 'sign.ai.folder_suggest_source',
  input: z.strictObject({
    envelopeId: zId,
  }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignFolderSuggestSource> => {
    assertUser(ctx);
    const aiStopped = await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId);

    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!envelope) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, envelope);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, envelope);

    const folderRows = await ctx.trx
      .selectFrom('ludy_sign.folder')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('name', 'asc')
      .limit(100)
      .execute();

    return {
      aiStopped,
      envelopeId: envelope.id,
      title: envelope.title,
      sourceKind: envelope.source_kind,
      existingFolders: folderRows.map((row) => ({ id: row.id, name: row.name })),
    };
  },
});

export interface SignFolderSuggestSource {
  aiStopped: boolean;
  envelopeId: string;
  title: string;
  sourceKind: string;
  existingFolders: Array<{ id: string; name: string }>;
}

export interface SignAttachmentChecklistSlotSource {
  id: string;
  label: string | null;
  required: boolean;
  signerId: string;
  signerName: string;
  signerRoleLabel: string | null;
  signerStatus: string;
  attachmentFileId: string | null;
  attachmentFilename: string | null;
  attachmentContentType: string | null;
  attachmentSizeBytes: number | null;
  attachmentSha256: string | null;
  kycStatus: 'unverified' | 'pending' | 'matched' | 'mismatch' | 'needs_review' | null;
  kycMode: string | null;
}

export interface SignAttachmentChecklistSource {
  aiStopped: boolean;
  envelopeId: string;
  title: string;
  status: string;
  sourceKind: string;
  slots: SignAttachmentChecklistSlotSource[];
}

const signAiAttachmentChecklistSource = defineQuery({
  name: 'sign.ai.attachment_checklist_source',
  input: z.strictObject({
    envelopeId: zId,
  }),
  access: READERS,
  handler: async (ctx, input): Promise<SignAttachmentChecklistSource> => {
    assertUser(ctx);

    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!envelope) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, envelope);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, envelope);

    const [aiStopped, fieldRows, signerRows, kycRows] = await Promise.all([
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_sign.field')
        .select([
          'id',
          'label',
          'required',
          'signer_id',
          'attachment_file_id',
          'attachment_filename',
          'attachment_content_type',
          'attachment_size_bytes',
          'attachment_sha256',
          'page_number',
          'y_norm',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .where('field_type', '=', 'attachment')
        .orderBy('page_number', 'asc')
        .orderBy('y_norm', 'asc')
        .orderBy('id', 'asc')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['id', 'name', 'role_label', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.kyc_check')
        .select(['field_id', 'file_id', 'status', 'mode', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', envelope.id)
        .orderBy('updated_at', 'desc')
        .limit(200)
        .execute(),
    ]);

    const signerById = new Map(signerRows.map((row) => [row.id, row]));
    const kycByFieldAndFile = new Map<
      string,
      { status: SignAttachmentChecklistSlotSource['kycStatus']; mode: string | null }
    >();
    for (const row of kycRows) {
      const key = `${row.field_id}:${row.file_id}`;
      if (!kycByFieldAndFile.has(key)) {
        const status =
          row.status === 'matched' ||
          row.status === 'mismatch' ||
          row.status === 'needs_review' ||
          row.status === 'pending' ||
          row.status === 'unverified'
            ? row.status
            : null;
        kycByFieldAndFile.set(key, { status, mode: row.mode ?? null });
      }
    }

    const slots: SignAttachmentChecklistSlotSource[] = fieldRows.map((row) => {
      const signer = signerById.get(row.signer_id);
      const kyc = row.attachment_file_id
        ? kycByFieldAndFile.get(`${row.id}:${row.attachment_file_id}`) ?? null
        : null;
      const sizeBytes =
        row.attachment_size_bytes === null || row.attachment_size_bytes === undefined
          ? null
          : Number(row.attachment_size_bytes);
      return {
        id: row.id,
        label: row.label ?? null,
        required: Boolean(row.required),
        signerId: row.signer_id,
        signerName: signer?.name ?? '',
        signerRoleLabel: signer?.role_label ?? null,
        signerStatus: signer?.status ?? 'pending',
        attachmentFileId: row.attachment_file_id ?? null,
        attachmentFilename: row.attachment_filename ?? null,
        attachmentContentType: row.attachment_content_type ?? null,
        attachmentSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
        attachmentSha256: row.attachment_sha256 ?? null,
        kycStatus: kyc?.status ?? null,
        kycMode: kyc?.mode ?? null,
      };
    });

    return {
      aiStopped,
      envelopeId: envelope.id,
      title: envelope.title,
      status: envelope.status,
      sourceKind: envelope.source_kind,
      slots,
    };
  },
});

export interface SignRenewalBriefSource {
  aiStopped: boolean;
  expiringCount: number;
  noticeOpenCount: number;
  pendingObligationCount: number;
  overdueObligationCount: number;
  depositCount: number;
  overdueDepositCount: number;
  totalDepositAmount: string;
  currency: string;
  topRenewals: Array<{ title: string; daysUntilExpiry: number | null; daysUntilNotice: number | null }>;
  topDeposits: Array<{ title: string; daysUntilDue: number | null; signerNotified: boolean }>;
}

const signAiRenewalBriefSource = defineQuery({
  name: 'sign.ai.renewal_brief_source',
  input: z.strictObject({}),
  access: READERS,
  handler: async (ctx): Promise<SignRenewalBriefSource> => {
    assertUser(ctx);
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : '';
    const todayVn = vietnamToday(new Date());

    let oblQ = ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .selectAll('o')
      .select([
        'e.title as env_title',
        'e.source_kind as env_source_kind',
        'e.created_by as env_created_by',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed');

    if (!isHrPrivilegedRole(ctx.role)) {
      oblQ = oblQ.where((eb) =>
        eb.or([eb('e.source_kind', '!=', 'hr_contract'), eb('e.created_by', '=', actorUserId)]),
      );
    }
    oblQ = oblQ.where((eb) =>
      eb.or([
        eb('e.source_kind', '!=', 'meeting_minutes'),
        sql<boolean>`ludy_sign.can_access_meeting_minutes_envelope_row(${eb.ref('e.org_id')}, ${eb.ref('e.source_id')}, ${eb.ref('e.created_by')}, ${eb.ref('e.status')}, ${eb.ref('e.retained_org_visible')}, ${eb.ref('e.retained_reader_ids')})`,
      ]),
    );

    const [aiStopped, joinedRows, deposits] = await Promise.all([
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
      oblQ
        .orderBy(sql`(o.expiry_date - COALESCE(o.renewal_notice_days, 0)) ASC NULLS LAST`)
        .orderBy('o.updated_at', 'desc')
        .orderBy('e.id', 'asc')
        .limit(100)
        .execute(),
      loadRadarDeposits(ctx, todayVn, 100),
    ]);

    const accessible = joinedRows.filter((r) =>
      canAccessEnvelopeRow(ctx, { source_kind: r.env_source_kind, created_by: r.env_created_by }),
    );

    let expiringCount = 0;
    let noticeOpenCount = 0;
    let pendingObligationCount = 0;
    let overdueObligationCount = 0;
    const rankedRenewals: Array<{
      rank: number;
      dayEpoch: number;
      title: string;
      daysUntilExpiry: number | null;
      daysUntilNotice: number | null;
    }> = [];

    for (const row of accessible) {
      const rec = toObligationRecord(row);
      const u = summarizeObligationUrgency(rec, todayVn);
      if (
        u.daysUntilExpiry !== null &&
        u.daysUntilExpiry >= 0 &&
        u.daysUntilNotice !== null &&
        u.daysUntilNotice <= RENEWAL_NOTICE_ALERT_WINDOW_DAYS
      ) {
        expiringCount += 1;
        if (u.daysUntilNotice <= 0) {
          noticeOpenCount += 1;
        }
      }
      pendingObligationCount += u.pendingObligationCount;
      overdueObligationCount += u.overdueObligationCount;
      rankedRenewals.push({
        rank: u.urgencyRank,
        dayEpoch: u.urgencyDayEpoch,
        title: row.env_title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 140),
        daysUntilExpiry: u.daysUntilExpiry,
        daysUntilNotice: u.daysUntilNotice,
      });
    }

    rankedRenewals.sort((a, b) => a.rank - b.rank || a.dayEpoch - b.dayEpoch);

    let overdueDepositCount = 0;
    let totalDepositDec = new Decimal(0);
    for (const d of deposits) {
      if (d.daysUntilDue !== null && d.daysUntilDue < 0 && d.signerNoticeAt === null) {
        overdueDepositCount += 1;
      }
      try {
        totalDepositDec = totalDepositDec.plus(new Decimal(d.amount));
      } catch {
        // Ignore malformed decimal strings defensively.
      }
    }

    return {
      aiStopped,
      expiringCount,
      noticeOpenCount,
      pendingObligationCount,
      overdueObligationCount,
      depositCount: deposits.length,
      overdueDepositCount,
      totalDepositAmount: trimDepositDecimalString(totalDepositDec.toFixed()),
      currency: 'VND',
      topRenewals: rankedRenewals.slice(0, 8).map((r) => ({
        title: r.title,
        daysUntilExpiry: r.daysUntilExpiry,
        daysUntilNotice: r.daysUntilNotice,
      })),
      topDeposits: deposits.slice(0, 8).map((d) => ({
        title: d.title.slice(0, 140),
        daysUntilDue: d.daysUntilDue,
        signerNotified: d.signerNoticeAt !== null,
      })),
    };
  },
});

const SIGN_SIGNER_DIRECTORY_SCAN_LIMIT = 2000;

const signerDirectory = defineQuery({
  name: 'sign.signer.directory',
  input: zSignSignerDirectoryInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignSignerDirectoryResult> => {
    assertUser(ctx);
    const limit = Math.min(30, Math.max(1, input.limit ?? SIGN_SIGNER_DIRECTORY_LIMIT_DEFAULT));
    const trimmedSearch = input.search?.trim() ?? '';
    const escapedSearch =
      trimmedSearch.length > 0 ? `%${trimmedSearch.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;

    type DirectoryRow = {
      name: string;
      email: string | null;
      phone: string | null;
      signer_role: 'signer' | 'approver' | 'cc';
      last_used_at: Date | string;
    };

    const { rows } =
      escapedSearch === null
        ? await sql<DirectoryRow>`
            WITH recent_signers AS (
              SELECT
                s.id,
                s.name,
                s.email,
                s.phone,
                s.signer_role,
                s.created_at
              FROM ludy_sign.signer AS s
              INNER JOIN ludy_sign.envelope AS e
                ON e.org_id = s.org_id AND e.id = s.envelope_id
              WHERE s.org_id = ${ctx.orgId}
                AND e.org_id = ${ctx.orgId}
                AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
                AND s.signer_role != 'cc'
                AND s.name <> 'Erased signer'
              ORDER BY s.created_at DESC, s.id DESC
              LIMIT ${SIGN_SIGNER_DIRECTORY_SCAN_LIMIT}
            )
            SELECT name, email, phone, signer_role, last_used_at
            FROM (
              SELECT DISTINCT ON (
                pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, ''))),
                pg_catalog.btrim(COALESCE(s.phone, '')),
                pg_catalog.lower(pg_catalog.btrim(s.name))
              )
                s.name,
                s.email,
                s.phone,
                s.signer_role,
                s.created_at AS last_used_at
              FROM recent_signers AS s
              ORDER BY
                pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, ''))),
                pg_catalog.btrim(COALESCE(s.phone, '')),
                pg_catalog.lower(pg_catalog.btrim(s.name)),
                s.created_at DESC,
                s.id DESC
            ) AS deduped
            ORDER BY last_used_at DESC, name ASC
            LIMIT ${limit}
          `.execute(ctx.trx)
        : await sql<DirectoryRow>`
            SELECT name, email, phone, signer_role, last_used_at
            FROM (
              SELECT DISTINCT ON (
                pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, ''))),
                pg_catalog.btrim(COALESCE(s.phone, '')),
                pg_catalog.lower(pg_catalog.btrim(s.name))
              )
                s.name,
                s.email,
                s.phone,
                s.signer_role,
                s.created_at AS last_used_at
              FROM ludy_sign.signer AS s
              INNER JOIN ludy_sign.envelope AS e
                ON e.org_id = s.org_id AND e.id = s.envelope_id
              WHERE s.org_id = ${ctx.orgId}
                AND e.org_id = ${ctx.orgId}
                AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
                AND s.signer_role != 'cc'
                AND s.name <> 'Erased signer'
                AND (
                  s.name ILIKE ${escapedSearch} ESCAPE '\\'
                  OR COALESCE(s.email, '') ILIKE ${escapedSearch} ESCAPE '\\'
                  OR COALESCE(s.phone, '') ILIKE ${escapedSearch} ESCAPE '\\'
                )
              ORDER BY
                pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, ''))),
                pg_catalog.btrim(COALESCE(s.phone, '')),
                pg_catalog.lower(pg_catalog.btrim(s.name)),
                s.created_at DESC,
                s.id DESC
            ) AS deduped
            ORDER BY last_used_at DESC, name ASC
            LIMIT ${limit}
          `.execute(ctx.trx);

    return {
      items: rows.map((row) => ({
        name: row.name,
        email: row.email,
        phone: row.phone,
        signerRole: row.signer_role,
        lastUsedAt: new Date(row.last_used_at).toISOString(),
      })),
    };
  },
});

const FIELD_RESPONSE_CONTRACT_NO_RE =
  /(?<![\p{L}\p{N}/])(?:\d{1,6}\/(?:19|20|21)\d{2}\/\p{Lu}[\p{Lu}\p{N}]{0,11}(?:-[\p{Lu}\p{N}]{1,16})?|(?:[\p{Lu}\p{N}]{1,16}-)?\p{Lu}[\p{Lu}\p{N}]{0,11}\/(?:19|20|21)\d{2}\/\d{1,6})(?![\p{L}\p{N}])/u;
const FIELD_RESPONSE_TOTAL_HINT_RE =
  /\b(?:grand\s*total|contract\s*value|total\s*amount|tong\s*cong|tong\s*gia\s*tri|gia\s*tri\s*hop\s*dong|tong\s*thanh\s*toan|thanh\s*tien|tong|total)\b/i;

function normalizeResponseColumnSlug(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function defaultResponseFieldLabel(fieldType: SignResponseFieldType, pageNumber: number): string {
  switch (fieldType) {
    case 'pricing_table':
      return `Pricing table (p.${pageNumber})`;
    case 'formula':
      return `Formula (p.${pageNumber})`;
    case 'number':
      return `Number (p.${pageNumber})`;
    case 'date':
      return `Date (p.${pageNumber})`;
    case 'checkbox':
      return `Checkbox (p.${pageNumber})`;
    case 'dropdown':
      return `Dropdown (p.${pageNumber})`;
    case 'radio':
      return `Radio (p.${pageNumber})`;
    case 'text':
      return `Text (p.${pageNumber})`;
  }
}

function parseExactDecimalString(raw: string | null | undefined, fixedDecimals?: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return null;
    if (fixedDecimals !== undefined) {
      return dec.toFixed(fixedDecimals);
    }
    return trimDepositDecimalString(dec.toFixed());
  } catch {
    return null;
  }
}

function extractContractNumberForResponse(
  title: string,
  pendingMergeValuesJson: unknown,
): string | null {
  for (const pair of parseJsonStringRecord(pendingMergeValuesJson)) {
    const keyLower = pair.key.toLowerCase();
    if (
      keyLower === 'contract_number' ||
      keyLower === 'so_hop_dong' ||
      keyLower === 'contract.number'
    ) {
      return pair.value.slice(0, 120);
    }
  }
  const match = FIELD_RESPONSE_CONTRACT_NO_RE.exec((title ?? '').normalize('NFC').slice(0, 400));
  return match?.[0] ?? null;
}

function extractTemplateIdFromGenesisEvent(raw: unknown): string | null {
  const payload = parseEventPayload(raw);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const candidate = (payload as Record<string, unknown>)['templateId'];
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return zId.safeParse(trimmed).success ? trimmed : null;
}

const envelopeFieldResponses = defineQuery({
  name: 'sign.envelope.field_responses',
  input: zSignEnvelopeFieldResponsesInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignEnvelopeFieldResponsesResult> => {
    assertUser(ctx);
    const maxEnvelopes = Math.min(
      SIGN_FIELD_RESPONSES_ENVELOPES_MAX,
      Math.max(1, input.limit ?? SIGN_FIELD_RESPONSES_ENVELOPES_MAX),
    );

    const buildFilteredBase = () => {
      let base = ctx.trx
        .selectFrom('ludy_sign.envelope')
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'completed');
      base = applyEnvelopeVisibilityFilter(base, ctx);
      base = applyMeetingMinutesVisibilityFilter(base, ctx);

      if (input.envelopeIds !== undefined) {
        const uniqueIds = Array.from(new Set(input.envelopeIds));
        base = base.where('id', 'in', uniqueIds);
      }
      if (input.folderId !== undefined) {
        const folderId = input.folderId;
        base = base.where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_sign.envelope_folder as ef')
              .select(sql`1`.as('one'))
              .where('ef.org_id', '=', ctx.orgId)
              .whereRef('ef.envelope_id', '=', 'ludy_sign.envelope.id')
              .where('ef.folder_id', '=', folderId),
          ),
        );
      }
      if (input.templateId !== undefined) {
        const templateId = input.templateId;
        // Template attribution matches analytics.ts (zero migrations):
        // signing_event ('envelope_created' -> payload_json.templateId) covers template sends,
        // direct-link envelopes (public_append_event writes templateId), and bulk sends;
        // ludy_sign.bulk_send.template_id serves as a fallback for bulk-send envelopes.
        base = base.where(
          sql<boolean>`(
            EXISTS (
              SELECT 1 FROM ludy_sign.signing_event AS se
              WHERE se.org_id = ${ctx.orgId}::uuid
                AND se.envelope_id = ludy_sign.envelope.id
                AND se.event_type = 'envelope_created'
                AND se.payload_json->>'templateId' = ${templateId}
            )
            OR (
              ludy_sign.envelope.bulk_send_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM ludy_sign.bulk_send AS bs
                WHERE bs.org_id = ${ctx.orgId}::uuid
                  AND bs.id = ludy_sign.envelope.bulk_send_id
                  AND bs.template_id = ${templateId}::uuid
              )
            )
          )`,
        );
      }
      if (input.dateFrom !== undefined) {
        base = base.where(
          sql<boolean>`completed_at >= (${input.dateFrom}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
        );
      }
      if (input.dateTo !== undefined) {
        base = base.where(
          sql<boolean>`completed_at < ((${input.dateTo}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
        );
      }
      return base;
    };

    const countRow = await buildFilteredBase()
      .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
      .executeTakeFirst();
    const totalMatched = Number(countRow?.cnt ?? 0);
    if (totalMatched === 0) {
      return {
        columns: [],
        rows: [],
        totalMatched: 0,
        truncated: false,
        envelopesTruncated: false,
        columnsTruncated: false,
        hasConfidentialRows: false,
      };
    }

    const rawEnvRows = await buildFilteredBase()
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'sealed_file_id',
        'certificate_code',
        'completed_at',
        'created_at',
        'created_by',
        'bulk_send_id',
        'pending_merge_values_json',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .orderBy('completed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(maxEnvelopes + 1)
      .execute();

    // Defense-in-depth zero-query row-level check; hr_contract and meeting_minutes are already filtered in SQL.
    const verifiedEnvRows = rawEnvRows.filter(
      (env) => !isErasedMinutesEnvelope(env) && canAccessEnvelopeRow(ctx, env),
    );
    const droppedCount = rawEnvRows.length - verifiedEnvRows.length;
    const visibleTotalMatched = Math.max(verifiedEnvRows.length, totalMatched - droppedCount);

    const envelopesTruncated =
      verifiedEnvRows.length > maxEnvelopes ||
      (rawEnvRows.length > maxEnvelopes && visibleTotalMatched > maxEnvelopes);
    const envRows = verifiedEnvRows.slice(0, maxEnvelopes);
    if (envRows.length === 0) {
      return {
        columns: [],
        rows: [],
        totalMatched: 0,
        truncated: false,
        envelopesTruncated: false,
        columnsTruncated: false,
        hasConfidentialRows: false,
      };
    }

    const envelopeIds = envRows.map((r) => r.id);
    const bulkSendIds = Array.from(
      new Set(envRows.map((r) => r.bulk_send_id).filter((id): id is string => Boolean(id))),
    );

    // Explicitly omit signature_png_base64 and attachment_file_id so image/file blobs never enter memory.
    const [signerRows, fieldRows, folderRows, genesisEvents, bulkSendRows] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_sign.signer')
          .select([
            'id',
            'envelope_id',
            'name',
            'email',
            'signer_role',
            'role_key',
            'role_label',
            'routing_order',
            'signed_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', envelopeIds)
          .where('signer_role', '!=', 'cc')
          .orderBy('routing_order', 'asc')
          .orderBy('id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_sign.field as f')
          .leftJoin('ludy_sign.envelope_document as d', (join) =>
            join.onRef('d.org_id', '=', 'f.org_id').onRef('d.id', '=', 'f.document_id'),
          )
          .select([
            'f.id',
            'f.envelope_id',
            'f.signer_id',
            'f.field_type',
            'f.field_key',
            'f.label',
            'f.page_number',
            'f.y_norm',
            'f.x_norm',
            'f.required',
            'f.options_json',
            'f.formula_json',
            'f.condition_json',
            'f.value_text',
            'f.value_checked',
            'f.filled_at',
            'f.created_at',
          ])
          .where('f.org_id', '=', ctx.orgId)
          .where('f.envelope_id', 'in', envelopeIds)
          .where('f.field_type', 'in', [...SIGN_RESPONSE_FIELD_TYPES])
          .orderBy(sql`COALESCE(d.doc_index, 1)`, 'asc')
          .orderBy('f.page_number', 'asc')
          .orderBy('f.y_norm', 'asc')
          .orderBy('f.x_norm', 'asc')
          .orderBy('f.created_at', 'asc')
          .orderBy('f.id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_sign.envelope_folder as ef')
          .innerJoin('ludy_sign.folder as fd', (join) =>
            join.onRef('fd.org_id', '=', 'ef.org_id').onRef('fd.id', '=', 'ef.folder_id'),
          )
          .select(['ef.envelope_id', 'fd.id as folder_id', 'fd.name as folder_name'])
          .where('ef.org_id', '=', ctx.orgId)
          .where('ef.envelope_id', 'in', envelopeIds)
          .execute(),
        ctx.trx
          .selectFrom('ludy_sign.signing_event')
          .select(['envelope_id', 'payload_json'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', 'in', envelopeIds)
          .where('event_type', '=', 'envelope_created')
          .orderBy('seq', 'asc')
          .execute(),
        bulkSendIds.length > 0
          ? ctx.trx
              .selectFrom('ludy_sign.bulk_send')
              .select(['id', 'template_id'])
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', bulkSendIds)
              .execute()
          : Promise.resolve([]),
      ]);

    const templateIdFromEvent = new Map<string, string>();
    for (const ev of genesisEvents) {
      if (templateIdFromEvent.has(ev.envelope_id)) continue;
      const tplId = extractTemplateIdFromGenesisEvent(ev.payload_json);
      if (tplId) templateIdFromEvent.set(ev.envelope_id, tplId);
    }
    const templateIdByBulk = new Map(bulkSendRows.map((b) => [b.id, b.template_id]));

    const resolvedTemplateIdByEnv = new Map<string, string | null>();
    const templateIdsToLoad = new Set<string>();
    for (const env of envRows) {
      const tplId =
        templateIdFromEvent.get(env.id) ??
        (env.bulk_send_id ? templateIdByBulk.get(env.bulk_send_id) : undefined) ??
        null;
      resolvedTemplateIdByEnv.set(env.id, tplId);
      if (tplId) templateIdsToLoad.add(tplId);
    }

    const templateTitleById = new Map<string, string>();
    if (templateIdsToLoad.size > 0) {
      const tplRows = await ctx.trx
        .selectFrom('ludy_sign.template')
        .select(['id', 'title'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', Array.from(templateIdsToLoad))
        .execute();
      for (const tpl of tplRows) {
        templateTitleById.set(tpl.id, tpl.title);
      }
    }

    const folderByEnv = new Map(
      folderRows.map((fr) => [fr.envelope_id, { folderId: fr.folder_id, folderName: fr.folder_name }]),
    );

    const signersByEnv = new Map<string, SignFieldResponseSigner[]>();
    const signerById = new Map<string, SignFieldResponseSigner>();
    for (const s of signerRows) {
      const mapped: SignFieldResponseSigner = {
        signerId: s.id,
        name: s.name,
        email: s.email ?? null,
        signerRole: s.signer_role === 'approver' ? 'approver' : 'signer',
        roleKey: s.role_key ?? null,
        roleLabel: s.role_label,
        signedAt: isoOrNull(s.signed_at),
      };
      signerById.set(s.id, mapped);
      const list = signersByEnv.get(s.envelope_id) ?? [];
      list.push(mapped);
      signersByEnv.set(s.envelope_id, list);
    }

    const fieldsByEnv = new Map<string, typeof fieldRows>();
    for (const f of fieldRows) {
      const list = fieldsByEnv.get(f.envelope_id) ?? [];
      list.push(f);
      fieldsByEnv.set(f.envelope_id, list);
    }

    const columnsByKey = new Map<string, SignFieldResponseColumn>();
    let columnsTruncated = false;

    const rows: SignFieldResponseRow[] = [];
    let hasConfidentialRows = false;

    for (const env of envRows) {
      if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
        hasConfidentialRows = true;
      }
      const envSigners = signersByEnv.get(env.id) ?? [];
      const envFields = fieldsByEnv.get(env.id) ?? [];
      const usedKeysInEnv = new Set<string>();
      const cells: Record<string, SignFieldResponseCell> = {};

      let pricingSumVnd: InstanceType<typeof Decimal> | null = null;
      const formulaCandidates: Array<{
        fieldKey: string | null;
        label: string | null;
        decimalValue: string;
        currency: string | null;
      }> = [];
      const referencedFormulaKeys = new Set<string>();

      for (const f of envFields) {
        const fieldType = f.field_type as SignResponseFieldType;
        if (fieldType === 'formula') {
          const fm = parseFieldFormula(f.formula_json);
          if (fm) {
            for (const ref of extractSignFormulaReferences(fm.expression)) {
              referencedFormulaKeys.add(ref);
            }
          }
        }
      }

      for (const f of envFields) {
        const fieldType = f.field_type as SignResponseFieldType;
        const trimmedKey = f.field_key?.trim() || null;
        const trimmedLabel = f.label?.trim() || null;
        const signerMeta = signerById.get(f.signer_id);

        const slug = trimmedLabel ? normalizeResponseColumnSlug(trimmedLabel) : '';
        const baseColumnKey = trimmedKey
          ? `key:${trimmedKey}`
          : slug
            ? `lbl:${fieldType}:${slug}`
            : `pos:${fieldType}:p${f.page_number}`;

        let columnKey = baseColumnKey;
        let duplicateOrdinal = 1;
        while (usedKeysInEnv.has(columnKey)) {
          duplicateOrdinal += 1;
          columnKey = `${baseColumnKey}#${duplicateOrdinal}`;
        }
        usedKeysInEnv.add(columnKey);

        const baseDisplayLabel = trimmedLabel ?? trimmedKey ?? defaultResponseFieldLabel(fieldType, f.page_number);
        const displayLabel =
          duplicateOrdinal > 1 && signerMeta?.roleLabel
            ? `${baseDisplayLabel} (${signerMeta.roleLabel})`.slice(0, 240)
            : duplicateOrdinal > 1
              ? `${baseDisplayLabel} (#${duplicateOrdinal})`.slice(0, 240)
              : baseDisplayLabel.slice(0, 240);

        const formulaMeta = fieldType === 'formula' ? parseFieldFormula(f.formula_json) : null;
        const colCurrency =
          fieldType === 'pricing_table'
            ? 'VND'
            : formulaMeta?.currency && formulaMeta.currency !== 'none'
              ? formulaMeta.currency
              : null;
        const colDecimals =
          fieldType === 'pricing_table' ? 0 : formulaMeta ? formulaMeta.decimals : null;

        let includeCell = columnsByKey.has(columnKey);
        if (!includeCell) {
          if (columnsByKey.size >= SIGN_FIELD_RESPONSES_COLUMNS_MAX) {
            columnsTruncated = true;
          } else {
            columnsByKey.set(columnKey, {
              columnKey,
              fieldKey: trimmedKey,
              label: displayLabel,
              fieldType,
              currency: colCurrency,
              decimals: colDecimals,
            });
            includeCell = true;
          }
        }

        const conditionallyHidden = f.condition_json !== null && f.filled_at === null;
        let displayValue = '';
        let decimalValue: string | null = null;
        let checkedValue: boolean | null = null;
        let packageName: string | null = null;
        let filled = false;

        if (!conditionallyHidden) {
          switch (fieldType) {
            case 'pricing_table': {
              let computed = parseSignPricingTableComputed(f.value_text);
              if (!computed && f.value_text) {
                const rawCfg = parseFieldOptions(f.options_json);
                const cfgParsed = zSignPricingTableConfig.safeParse(rawCfg);
                let selParsed = null;
                try {
                  selParsed = zSignPricingTableSelection.safeParse(JSON.parse(f.value_text));
                } catch {
                  selParsed = null;
                }
                if (cfgParsed.success && selParsed?.success) {
                  const evalRes = evaluateSignPricingTable(cfgParsed.data, selParsed.data, Decimal);
                  if (evalRes.ok) computed = evalRes.result;
                }
              }
              if (computed) {
                decimalValue = parseExactDecimalString(computed.grandTotal);
                packageName = computed.packageName || null;
                displayValue = decimalValue ?? computed.grandTotal;
                filled = decimalValue !== null;
                if (decimalValue !== null) {
                  pricingSumVnd = (pricingSumVnd ?? new Decimal(0)).plus(new Decimal(decimalValue));
                }
              }
              break;
            }
            case 'formula': {
              const rawVal = f.value_text?.trim() ?? '';
              if (rawVal.length > 0) {
                decimalValue = parseExactDecimalString(rawVal, formulaMeta?.decimals);
                displayValue = decimalValue ?? rawVal;
                filled = true;
                if (decimalValue !== null) {
                  formulaCandidates.push({
                    fieldKey: trimmedKey,
                    label: trimmedLabel,
                    decimalValue,
                    currency: colCurrency,
                  });
                }
              }
              break;
            }
            case 'number': {
              const rawVal = f.value_text?.trim() ?? '';
              if (rawVal.length > 0) {
                decimalValue = parseExactDecimalString(rawVal);
                displayValue = decimalValue ?? rawVal;
                filled = true;
              }
              break;
            }
            case 'checkbox': {
              if (f.filled_at !== null || f.value_checked !== null) {
                checkedValue = Boolean(f.value_checked);
                displayValue = checkedValue ? 'true' : 'false';
                filled = f.filled_at !== null || checkedValue;
              }
              break;
            }
            case 'text':
            case 'date':
            case 'dropdown':
            case 'radio': {
              const rawVal = (f.value_text ?? '').trim();
              displayValue = rawVal;
              filled = rawVal.length > 0;
              break;
            }
          }
        }

        if (includeCell) {
          cells[columnKey] = {
            fieldType,
            displayValue,
            decimalValue,
            checkedValue,
            packageName,
            required: Boolean(f.required),
            filled,
            conditionallyHidden,
          };
        }
      }

      let totalDecimal: string | null = null;
      let totalCurrency: string | null = null;
      if (pricingSumVnd !== null) {
        totalDecimal = trimDepositDecimalString(pricingSumVnd.toFixed());
        totalCurrency = 'VND';
      } else if (formulaCandidates.length > 0) {
        const sinkFormulas = formulaCandidates.filter(
          (fc) => !fc.fieldKey || !referencedFormulaKeys.has(fc.fieldKey),
        );
        const pool = sinkFormulas.length > 0 ? sinkFormulas : formulaCandidates;
        const chosen =
          pool.find(
            (fc) =>
              fc.currency !== null &&
              FIELD_RESPONSE_TOTAL_HINT_RE.test(
                `${fc.fieldKey ?? ''} ${(fc.label ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd')}`,
              ),
          ) ??
          pool.find((fc) => fc.currency !== null) ??
          pool[pool.length - 1] ??
          null;
        if (chosen) {
          totalDecimal = chosen.decimalValue;
          totalCurrency = chosen.currency;
        }
      }

      const tplId = resolvedTemplateIdByEnv.get(env.id) ?? null;
      const folderInfo = folderByEnv.get(env.id);
      const signerNames = envSigners.map((s) => s.name.trim()).filter(Boolean);
      const signerEmails = envSigners
        .map((s) => s.email?.trim() ?? '')
        .filter((e) => e.length > 0);
      const signerRoles = envSigners
        .map((s) => s.roleLabel.trim() || (s.roleKey ?? '').trim())
        .filter(Boolean);

      rows.push({
        envelopeId: env.id,
        title: env.title,
        contractNumber: extractContractNumberForResponse(env.title, env.pending_merge_values_json),
        sourceKind: env.source_kind,
        completedAt: isoOrNull(env.completed_at),
        certificateCode: env.certificate_code ?? null,
        templateId: tplId,
        templateTitle: tplId ? (templateTitleById.get(tplId) ?? null) : null,
        folderId: folderInfo?.folderId ?? null,
        folderName: folderInfo?.folderName ?? null,
        signerName: signerNames.length > 0 ? signerNames.join('; ') : null,
        signerEmail: signerEmails.length > 0 ? signerEmails.join('; ') : null,
        signerRole: signerRoles.length > 0 ? signerRoles.join('; ') : null,
        signers: envSigners,
        totalDecimal,
        totalCurrency,
        cells,
      });
    }

    return {
      columns: Array.from(columnsByKey.values()),
      rows,
      totalMatched: visibleTotalMatched,
      truncated: envelopesTruncated || columnsTruncated,
      envelopesTruncated,
      columnsTruncated,
      hasConfidentialRows,
    };
  },
});


const zEnvelopePrepPagesSourceInput = z
  .strictObject({
    envelopeId: zId,
    documentId: zId.nullable().optional(),
    pages: z
      .array(
        z.strictObject({
          sourcePage: z.number().int().min(1).max(200),
          rotateDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
        }),
      )
      .min(1)
      .max(200),
    confirmDropAffectedFields: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    for (let i = 0; i < value.pages.length; i += 1) {
      const pageOp = value.pages[i];
      if (!pageOp) continue;
      if (seen.has(pageOp.sourcePage)) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', i, 'sourcePage'],
          message: `Duplicate sourcePage ${pageOp.sourcePage} is not allowed`,
        });
      }
      seen.add(pageOp.sourcePage);
    }
  });

const envelopePrepPagesSource = defineQuery({
  name: 'sign.envelope.prep_pages_source',
  input: zEnvelopePrepPagesSourceInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : '';
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'approval_status',
        'direct_link_id',
        'pending_merge_values_json',
        'source_kind',
        'source_id',
        'source_file_id',
        'source_storage_key',
        'source_generation',
        'source_sha256',
        'inspect_status',
        'page_count',
        'version',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertEnvelopeDraftUnlocked(row);
    if (row.direct_link_id !== null || row.pending_merge_values_json !== null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        409,
        'Draft PDF pages cannot be edited while preparing a public self-serve or Word-merge envelope',
      );
    }

    let targetDoc: {
      id: string;
      doc_index: number;
      file_id: string;
      storage_key: string;
      generation: string;
      source_sha256: string;
      inspect_status: string;
      page_count: number | null;
    } | null = null;

    if (input.documentId) {
      const found = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select([
          'id',
          'doc_index',
          'file_id',
          'storage_key',
          'generation',
          'source_sha256',
          'inspect_status',
          'page_count',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, 'Packet document not found');
      }
      targetDoc = found;
    } else {
      const firstDoc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select([
          'id',
          'doc_index',
          'file_id',
          'storage_key',
          'generation',
          'source_sha256',
          'inspect_status',
          'page_count',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .executeTakeFirst();
      targetDoc = firstDoc ?? null;
    }

    const inspectStatus = targetDoc ? targetDoc.inspect_status : row.inspect_status;
    if (inspectStatus === 'failed') {
      throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Cannot edit pages of a PDF whose inspection failed');
    }

    const effectivePageCount = targetDoc ? targetDoc.page_count : row.page_count;
    if (effectivePageCount !== null) {
      for (const op of input.pages) {
        if (op.sourcePage > effectivePageCount) {
          throw new DomainError(
            'SIGN_INVALID_PAGE_PREP',
            422,
            `Requested sourcePage ${op.sourcePage} exceeds document page count ${effectivePageCount}`,
          );
        }
      }
    }

    const fileId = targetDoc ? targetDoc.file_id : row.source_file_id;
    const storageKey = targetDoc ? targetDoc.storage_key : row.source_storage_key;
    const generation = targetDoc ? targetDoc.generation : row.source_generation;
    const sha256 = targetDoc ? targetDoc.source_sha256 : row.source_sha256;
    if (!fileId || !storageKey || !generation || !sha256) {
      throw new DomainError('SIGN_INVALID_SOURCE_FILE', 409, 'Draft envelope has no source PDF file');
    }

    const fileRow = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', fileId)
      .executeTakeFirst();

    let fieldsQuery = ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'page_number', 'document_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id);
    if (targetDoc) {
      if (targetDoc.doc_index === 1) {
        const docId = targetDoc.id;
        fieldsQuery = fieldsQuery.where((eb) =>
          eb.or([eb('document_id', '=', docId), eb('document_id', 'is', null)]),
        );
      } else {
        fieldsQuery = fieldsQuery.where('document_id', '=', targetDoc.id);
      }
    } else {
      fieldsQuery = fieldsQuery.where('document_id', 'is', null);
    }
    const fields = await fieldsQuery.execute();

    const opBySourcePage = new Map<number, { newPage: number; rotateDeg: 0 | 90 | 180 | 270 }>();
    for (let i = 0; i < input.pages.length; i += 1) {
      const op = input.pages[i];
      if (!op) continue;
      opBySourcePage.set(op.sourcePage, { newPage: i + 1, rotateDeg: op.rotateDeg });
    }

    const affectedPagesSet = new Set<number>();
    let affectedFieldCount = 0;
    for (const field of fields) {
      const mapped = opBySourcePage.get(field.page_number);
      if (!mapped || mapped.rotateDeg !== 0) {
        affectedFieldCount += 1;
        affectedPagesSet.add(field.page_number);
      }
    }
    if (affectedFieldCount > 0 && !input.confirmDropAffectedFields) {
      const affectedPages = [...affectedPagesSet].sort((a, b) => a - b);
      throw new DomainError(
        'SIGN_PREP_AFFECTS_FIELDS',
        409,
        'Some placed fields sit on deleted or rotated pages and require confirmation to drop',
        { affectedFieldCount, affectedPages },
      );
    }

    return {
      envelopeId: row.id,
      documentId: targetDoc?.id ?? null,
      docIndex: targetDoc?.doc_index ?? 1,
      fileId,
      storageKey,
      generation,
      sha256,
      filename: fileRow?.filename ?? 'document.pdf',
      expectedVersion: row.version,
      pageCount: effectivePageCount,
    };
  },
});

export const envelopeEngagement = defineQuery({
  name: 'sign.envelope.engagement',
  input: zSignEnvelopeEngagementInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignEnvelopeEngagementResult> => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'page_count',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const [signerRows, viewRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['id', 'name', 'role_label', 'status', 'signer_role', 'routing_order'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('signer_role', '!=', 'cc')
        .orderBy('routing_order', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.signer_page_view')
        .select(['signer_id', 'page_number', 'view_count', 'dwell_ms', 'last_viewed_at'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('page_number', 'asc')
        .execute(),
    ]);

    const pickTopPage = (items: readonly SignEnvelopeEngagementPageItem[]): number | null => {
      let best: SignEnvelopeEngagementPageItem | null = null;
      for (const item of items) {
        if (item.viewCount <= 0 && item.dwellMs <= 0) continue;
        if (
          !best ||
          item.dwellMs > best.dwellMs ||
          (item.dwellMs === best.dwellMs && item.viewCount > best.viewCount) ||
          (item.dwellMs === best.dwellMs && item.viewCount === best.viewCount && item.pageNumber < best.pageNumber)
        ) {
          best = item;
        }
      }
      return best ? best.pageNumber : null;
    };

    const bySigner = new Map<string, SignEnvelopeEngagementPageItem[]>();
    const aggregateByPage = new Map<
      number,
      { viewCount: number; dwellMs: number; lastViewedAtMs: number | null; lastViewedAt: string | null }
    >();

    for (const row of viewRows) {
      const lastViewedAt = isoOrNull(row.last_viewed_at);
      const lastViewedAtMs = row.last_viewed_at ? new Date(row.last_viewed_at).getTime() : null;
      const pageItem: SignEnvelopeEngagementPageItem = {
        pageNumber: row.page_number,
        viewCount: row.view_count,
        dwellMs: row.dwell_ms,
        lastViewedAt,
      };
      const existingList = bySigner.get(row.signer_id);
      if (existingList) {
        existingList.push(pageItem);
      } else {
        bySigner.set(row.signer_id, [pageItem]);
      }

      const agg = aggregateByPage.get(row.page_number);
      if (agg) {
        agg.viewCount += row.view_count;
        agg.dwellMs += row.dwell_ms;
        if (lastViewedAtMs !== null && (agg.lastViewedAtMs === null || lastViewedAtMs > agg.lastViewedAtMs)) {
          agg.lastViewedAtMs = lastViewedAtMs;
          agg.lastViewedAt = lastViewedAt;
        }
      } else {
        aggregateByPage.set(row.page_number, {
          viewCount: row.view_count,
          dwellMs: row.dwell_ms,
          lastViewedAtMs,
          lastViewedAt,
        });
      }
    }

    const signers: SignEnvelopeEngagementSignerItem[] = signerRows.map((s) => {
      const pages = (bySigner.get(s.id) ?? []).slice().sort((a, b) => a.pageNumber - b.pageNumber);
      let totalViewCount = 0;
      let totalDwellMs = 0;
      let latestMs: number | null = null;
      let latestIso: string | null = null;
      for (const p of pages) {
        totalViewCount += p.viewCount;
        totalDwellMs += p.dwellMs;
        if (p.lastViewedAt) {
          const ms = new Date(p.lastViewedAt).getTime();
          if (latestMs === null || ms > latestMs) {
            latestMs = ms;
            latestIso = p.lastViewedAt;
          }
        }
      }
      return {
        signerId: s.id,
        signerName: s.name,
        roleLabel: s.role_label,
        status: s.status,
        totalViewCount,
        totalDwellMs,
        topPageNumber: pickTopPage(pages),
        lastViewedAt: latestIso,
        pages,
      };
    });

    const pages: SignEnvelopeEngagementPageItem[] = [...aggregateByPage.entries()]
      .sort(([a], [b]) => a - b)
      .map(([pageNumber, agg]) => ({
        pageNumber,
        viewCount: agg.viewCount,
        dwellMs: agg.dwellMs,
        lastViewedAt: agg.lastViewedAt,
      }));

    let totalViewCount = 0;
    let totalDwellMs = 0;
    for (const p of pages) {
      totalViewCount += p.viewCount;
      totalDwellMs += p.dwellMs;
    }

    return {
      envelopeId: env.id,
      pageCount: env.page_count,
      totalViewCount,
      totalDwellMs,
      topPageNumber: pickTopPage(pages),
      pages,
      signers,
    };
  },
});

export const signQueries: SignQueryList = [
  envelopePrepPagesSource,
  envelopeList,
  envelopeFieldResponses,
  signerDirectory,
  envelopeBySource,
  envelopeGet,
  envelopeEvents,
  envelopeEngagement,
  envelopeLineage,
  envelopeVerify,
  envelopeInspectJobData,
  envelopeSealJobData,
  signToday,
  signDiffSource,
  signDrafterAiSource,
  signDrafterFollowupSource,
  signDrafterRenderPdf,
  signDrafterRenderFollowupPdf,
  signAiInviteDraftSource,
  signAiIntakeCheckSource,
  signAiFolderSuggestSource,
  signAiAttachmentChecklistSource,
  signAiRenewalBriefSource,
  ...signTemplateQueries,
  ...signAcceptanceQueries,
  ...signCaQueries,
  ...signKycQueries,
  ...signInPersonQueries,
  ...signObligationQueries,
  ...signProfileQueries,
  ...signVaultQueries,
  ...signPageTextQueries,
  ...signWebhookQueries,
  ...signPlaybookQueries,
  ...signApiKeyQueries,
  ...signMcpQueries,
  ...signDocxConvertQueries,
  ...signDriveImportQueries,
  ...signEnvelopeDocumentQueries,
  ...signDepositQueries,
  ...signInstallmentQueries,
  ...signSignalQueries,
  ...signDossierQueries,
  ...signChangeRequestQueries,
  ...signPostSealQueries,
  ...signCommentQueries,
  ...signBulkQueries,
  ...signApprovalQueries,
  ...signBrandingQueries,
  ...signFolderQueries,
  ...signClauseSnippetQueries,
  ...signMessagingQueries,
  ...signSealConfigQueries,
  ...signTemplateCatalogQueries,
  ...signReminderQueries,
  ...signPartyBriefQueries,
  ...signPulseQueries,
  ...signAnalyticsQueries,
];
