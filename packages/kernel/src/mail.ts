// Outbound mail in the kernel, step E1a of the Email plan (docs/plan/email.md §3.2-3.3, ADR-0034, issue #538).
// Every mail Ludy sends gets a ludy_kernel.mail_message row in the transaction of the command that sends it, after a
// check against the org's suppression list, so a mail to an address that bounced hard or was stopped by hand is
// recorded as suppressed and never handed to a mailer. Addresses are matched by a keyed hash
// (ludy_kernel.mail_address_hash), which outlives an erasure of the address.
//
// E1a sends nothing itself: the invite mail carries the raw invite token, which no table may hold, so the request
// that holds the token reads the row back (kernel.mail.direct.get), sends the mail unless it is suppressed and records
// the outcome with kernel.mail.record_direct.
//
// Queued mail (step E1b, #548): a command writes the row 'queued' with its merge data, and the worker sends it. One
// send per attempt through ludy_kernel.external_call (key mail:<message>:<attempt>): kernel.mail.queue.begin checks
// the suppression list again, marks the mail 'sending' and writes the call 'started' in one transaction; the worker
// renders and sends the mail outside it; kernel.mail.queue.record writes the outcome. An unknown outcome is
// 'ambiguous': marketing is never sent again, transactional mail only through a mailer that dedupes.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { ROADMAP_SHIPPED_MAIL_SOURCE, suppressionScopesForSource, ROADMAP_SHIPPED_MAIL_TEMPLATE, isMailAddress, zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import {
  countMonthlyBillableOutboundEmails,
  isCommercialEmailQuotaExempt,
  notifyQuotaSoftWarning,
  resolveSoftHardQuota,
  vietnamMonthBounds,
  type ResourceQuotaSnapshotReader,
} from './billing-quotas.ts';
import { recordReviewAskSentIfNeeded } from './review-ask-activity.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export type MailStream = 'system' | 'transactional' | 'marketing';
// `followup` (#12178) stops only the mail of source `meetings.followup`, the thank-you email after a meeting, on the kernel send path (`isSuppressed`, `createMailMessage`); the sign-up confirmation, the opt-in and its double opt-in token, the public Email API v1 list and the quote preflight ignore it. The Email module's campaign, audience, consent-import and sequence readers (and a few others) still read ANY live row as a block (#12195).
export type MailScope = 'all' | 'marketing' | 'followup';

// The right-hand side of the Message-ID when the deployment names none: a reserved name (RFC 2606) no mail system
// resolves, for tests and mail that is only logged.
export const DEFAULT_MESSAGE_ID_DOMAIN = 'ludy.invalid';
// The deployment's own domain for the Message-ID (the SMTP_FROM domain, else the PUBLIC_URL host), set once at boot so
// mail a module queues without naming one (the scheduled report, #704) is not sent with the reserved name.
let deploymentMessageIdDomain: string | undefined;
export function setMessageIdDomain(domain: string | undefined): void {
  deploymentMessageIdDomain = domain;
}
// How long the request that sent a mail may record its outcome.
export const DIRECT_RECORD_WINDOW_MS = 10 * 60 * 1000;

// The keyed hash of an address (lower-cased, trimmed and folded as invite_cap_key folds it).
export async function mailAddressHash(ctx: Pick<CommandContext, 'trx'>, address: string): Promise<string> {
  const { rows } = await sql<{ hash: string | null }>`SELECT ludy_kernel.mail_address_hash(${address}) AS hash`.execute(ctx.trx);
  const hash = rows[0]?.hash;
  if (!hash) throw new DomainError('VALIDATION', 422, 'Địa chỉ email trống');
  return hash;
}

// Keyed hashes for a deduplicated batch of addresses in one round trip.
export async function mailAddressHashes(ctx: Pick<CommandContext, 'trx'>, addresses: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(addresses)];
  const out = new Map<string, string>();
  if (unique.length === 0) return out;
  const { rows } = await sql<{ email: string; hash: string | null }>`
    SELECT e AS email, ludy_kernel.mail_address_hash(e) AS hash
      FROM pg_catalog.unnest(${unique}::text[]) AS e`.execute(ctx.trx);
  for (const r of rows) {
    if (!r.hash) throw new DomainError('VALIDATION', 422, 'Địa chỉ email trống');
    out.set(r.email, r.hash);
  }
  return out;
}

// Soft bounces (#539, Email plan §3.3): SOFT_BOUNCE_LIMIT of them within SOFT_BOUNCE_WINDOW_MS suppress marketing to
// the address for SOFT_BOUNCE_PAUSE_MS after the last one. Worked out from mail_event when a marketing mail is
// written, so the pause ends by itself and no row has to be lifted.
export const SOFT_BOUNCE_LIMIT = 3;
export const SOFT_BOUNCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const SOFT_BOUNCE_PAUSE_MS = 30 * 24 * 60 * 60 * 1000;

async function softBouncePaused(ctx: Pick<CommandContext, 'trx' | 'orgId'>, hash: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - SOFT_BOUNCE_PAUSE_MS - SOFT_BOUNCE_WINDOW_MS);
  const { rows } = await sql<{ at: Date }>`
    SELECT e.occurred_at AS at FROM ludy_kernel.mail_event e
    JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
    WHERE e.org_id = ${ctx.orgId} AND m.to_hash = ${hash} AND e.kind = 'bounce_soft' AND e.occurred_at >= ${since}
    ORDER BY e.occurred_at`.execute(ctx.trx);
  // A bounce that completes SOFT_BOUNCE_LIMIT within the window, recent enough that its pause still runs.
  return rows.some(
    (row, i) =>
      i >= SOFT_BOUNCE_LIMIT - 1 &&
      row.at.getTime() >= now.getTime() - SOFT_BOUNCE_PAUSE_MS &&
      row.at.getTime() - (rows[i - SOFT_BOUNCE_LIMIT + 1]?.at.getTime() ?? Number.NEGATIVE_INFINITY) < SOFT_BOUNCE_WINDOW_MS,
  );
}

// Whether the org must not send mail of this stream to the address: a live suppression of scope 'all', or for
// marketing mail one of scope 'marketing' or a run of soft bounces, or for the follow-up email (`source` meetings.followup) one of scope 'followup'.
export async function isSuppressed(ctx: Pick<CommandContext, 'trx' | 'orgId'>, hash: string, stream: MailStream, now: Date = new Date(), source: string | null = null): Promise<boolean> {
  const scopes: MailScope[] = stream === 'marketing' ? ['all', 'marketing'] : ['all'];
  scopes.push(...suppressionScopesForSource(source));
  const row = await ctx.trx
    .selectFrom('ludy_kernel.mail_suppression')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('to_hash', '=', hash)
    .where('scope', 'in', scopes)
    .where('lifted_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (row) return true;
  return stream === 'marketing' && softBouncePaused(ctx, hash, now);
}

// Batched suppression check matching isSuppressed() across a list of hashed addresses (zero N+1 loops).
export async function suppressedEmailHashes(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  hashes: readonly string[],
  streams: readonly MailStream[],
  now: Date = new Date(),
  source: string | null = null,
): Promise<Set<string>> {
  const unique = [...new Set(hashes)];
  const suppressed = new Set<string>();
  if (unique.length === 0) return suppressed;
  const scopeSet = new Set<MailScope>(['all']);
  if (streams.includes('marketing')) scopeSet.add('marketing');
  for (const s of suppressionScopesForSource(source)) scopeSet.add(s);
  const scopes = [...scopeSet];

  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_suppression')
    .select('to_hash')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('to_hash', 'in', unique)
    .where('scope', 'in', scopes)
    .where('lifted_at', 'is', null)
    .execute();
  for (const r of rows) suppressed.add(r.to_hash);

  if (streams.includes('marketing')) {
    const remaining = unique.filter((h) => !suppressed.has(h));
    if (remaining.length > 0) {
      const since = new Date(now.getTime() - SOFT_BOUNCE_PAUSE_MS - SOFT_BOUNCE_WINDOW_MS);
      const { rows: bounceRows } = await sql<{ to_hash: string; at: Date }>`
        SELECT m.to_hash, e.occurred_at AS at
          FROM ludy_kernel.mail_event e
          JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND m.to_hash = ANY(${remaining}::text[])
           AND e.kind = 'bounce_soft'
           AND e.occurred_at >= ${since}
         ORDER BY m.to_hash, e.occurred_at ASC`.execute(ctx.trx);
      const byHash = new Map<string, Date[]>();
      for (const br of bounceRows) {
        const list = byHash.get(br.to_hash) ?? [];
        list.push(br.at instanceof Date ? br.at : new Date(br.at));
        byHash.set(br.to_hash, list);
      }
      for (const [hash, times] of byHash.entries()) {
        const paused = times.some(
          (at, i) =>
            i >= SOFT_BOUNCE_LIMIT - 1 &&
            at.getTime() >= now.getTime() - SOFT_BOUNCE_PAUSE_MS &&
            at.getTime() - (times[i - SOFT_BOUNCE_LIMIT + 1]?.getTime() ?? Number.NEGATIVE_INFINITY) < SOFT_BOUNCE_WINDOW_MS,
        );
        if (paused) suppressed.add(hash);
      }
    }
  }
  return suppressed;
}

// Batched fail-closed unsubscribe check matching isEmailUnsubscribed() for email/party pairs (zero N+1 loops).
export async function unsubscribedEmails(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  candidates: ReadonlyArray<{ email: string; partyId?: string | null }>,
): Promise<{ emails: Set<string>; partyIds: Set<string> }> {
  const uniqueEmails = [...new Set(candidates.map((c) => c.email.trim().toLowerCase()).filter(Boolean))];
  const uniquePartyIds = [...new Set(candidates.map((c) => c.partyId).filter((id): id is string => Boolean(id)))];
  const emails = new Set<string>();
  const partyIds = new Set<string>();
  if (uniqueEmails.length === 0 && uniquePartyIds.length === 0) return { emails, partyIds };
  const { rows } = await sql<{
    value_norm: string;
    party_id: string | null;
    canonical_party_id: string | null;
    company_id: string | null;
  }>`
    SELECT DISTINCT cp.value_norm,
           p.id AS party_id,
           COALESCE(p.duplicate_of, p.id) AS canonical_party_id,
           p.company_id
      FROM ludy_kernel.contact_point cp
      JOIN ludy_email.subscription sub
        ON sub.org_id = cp.org_id
       AND sub.contact_point_id = cp.id
       AND sub.status = 'unsubscribed'
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = cp.org_id
       AND p.id = cp.party_id
       AND p.erased_at IS NULL
     WHERE cp.org_id = ${ctx.orgId}::uuid
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND (
         (${uniqueEmails.length > 0} AND cp.value_norm = ANY(${uniqueEmails}::text[]))
         OR (
           ${uniquePartyIds.length > 0}
           AND p.id IS NOT NULL
           AND (
             p.id = ANY(${uniquePartyIds}::uuid[])
             OR COALESCE(p.duplicate_of, p.id) = ANY(${uniquePartyIds}::uuid[])
             OR p.company_id = ANY(${uniquePartyIds}::uuid[])
           )
         )
       )`.execute(ctx.trx);
  for (const r of rows) {
    emails.add(r.value_norm);
    if (r.party_id) partyIds.add(r.party_id);
    if (r.canonical_party_id) partyIds.add(r.canonical_party_id);
    if (r.company_id) partyIds.add(r.company_id);
  }
  return { emails, partyIds };
}

// Returns the subset of canonical party IDs that have at least one unsubscribed Email subscription
// (checked only when the Email module is installed, under the caller's tenant RLS; #6831).
export async function unsubscribedEmailPartyIds(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  partyIds: readonly string[],
): Promise<Set<string>> {
  if (!ctx.installed('email') || partyIds.length === 0) return new Set();
  const unique = [...new Set(partyIds)];
  const { rows } = await sql<{ canonical_party_id: string }>`
    SELECT DISTINCT u.canonical_party_id
    FROM pg_catalog.unnest(${unique}::uuid[]) AS u(canonical_party_id)
    JOIN ludy_kernel.party p
      ON p.org_id = ${ctx.orgId}::uuid
     AND p.erased_at IS NULL
     AND (COALESCE(p.duplicate_of, p.id) = u.canonical_party_id OR p.company_id = u.canonical_party_id)
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = p.org_id
     AND cp.party_id = p.id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
    JOIN ludy_email.subscription sub
      ON sub.org_id = cp.org_id
     AND sub.contact_point_id = cp.id
     AND sub.status = 'unsubscribed'`.execute(ctx.trx);
  return new Set(rows.map((r) => r.canonical_party_id));
}

// Whether an email address (or its linked canonical party) has an unsubscribed Email subscription (#8185).
// Lives in the kernel so modules never name `ludy_email.*` directly (ADR-0031, plan §5.4). Checked fail-closed even
// when the Email app is switched off so an opted-out guest is never emailed a rebook invite.
export async function isEmailUnsubscribed(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  email: string,
  partyId?: string | null,
): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const { rows } = await sql<{ found: number }>`
    SELECT 1 AS found
    FROM ludy_kernel.contact_point cp
    JOIN ludy_email.subscription sub
      ON sub.org_id = cp.org_id
     AND sub.contact_point_id = cp.id
     AND sub.status = 'unsubscribed'
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = cp.org_id
     AND p.id = cp.party_id
     AND p.erased_at IS NULL
    WHERE cp.org_id = ${ctx.orgId}::uuid
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND (
        cp.value_norm = ${normalized}
        OR (${partyId ?? null}::uuid IS NOT NULL
            AND p.id IS NOT NULL
            AND (p.id = ${partyId ?? null}::uuid OR COALESCE(p.duplicate_of, p.id) = ${partyId ?? null}::uuid OR p.company_id = ${partyId ?? null}::uuid))
      )
    LIMIT 1`.execute(ctx.trx);
  return rows.length > 0;
}

// SQL predicate excluding canonical parties with an unsubscribed Email subscription (checked only when the Email module
// is installed, #6831/#8180). Lives in the kernel so modules never name `ludy_email.*` directly (ADR-0031, plan §5.4).
export function notUnsubscribedEmailSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  canonicalPartyCol: ReturnType<typeof sql.raw>,
): ReturnType<typeof sql> {
  if (!ctx.installed('email')) return sql``;
  return sql`
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          JOIN ludy_kernel.contact_point cp
            ON cp.org_id = ${ctx.orgId}::uuid
           AND cp.party_id = pm.member_party_id
           AND cp.kind = 'email'
           AND cp.erased_at IS NULL
          JOIN ludy_email.subscription sub
            ON sub.org_id = cp.org_id
           AND sub.contact_point_id = cp.id
           AND sub.status = 'unsubscribed'
          WHERE pm.canonical_party_id = ${canonicalPartyCol}
        )`;
}

// Checks whether the org-level Email sequence/marketing guard pause (#13305) is active.
// Lives in the kernel so CRM never names `ludy_email.*` directly (ADR-0031, plan §5.4).
export async function isEmailSequenceGuardPaused(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
): Promise<boolean> {
  if (!ctx.installed('email')) return false;
  const { rows } = await sql<{ paused: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_email.marketing_setting ms
      WHERE ms.org_id = ${ctx.orgId}::uuid
        AND ms.guard_paused_at IS NOT NULL
    ) AS paused
  `.execute(ctx.trx);
  return rows[0]?.paused === true;
}

// SQL predicate excluding canonical parties with a guard-paused or opt-out/suppression-stopped Email drip sequence
// enrollment (#13305, #13463), including parent `sequence.status = 'paused'` and matching normalized email addresses
// across unmerged party records. Lives in the kernel so CRM never names `ludy_email.*` directly (ADR-0031, plan §5.4).
export function notSequenceGuardBlockedSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  canonicalPartyCol: ReturnType<typeof sql.raw>,
): ReturnType<typeof sql> {
  if (!ctx.installed('email')) return sql``;
  return sql`
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          LEFT JOIN ludy_kernel.contact_point cp_member
            ON cp_member.org_id = ${ctx.orgId}::uuid
           AND cp_member.party_id = pm.member_party_id
           AND cp_member.kind = 'email'
           AND cp_member.erased_at IS NULL
          JOIN ludy_kernel.contact_point cp
            ON cp.org_id = ${ctx.orgId}::uuid
           AND cp.kind = 'email'
           AND cp.erased_at IS NULL
           AND (
             cp.party_id = pm.member_party_id
             OR (
               pm.member_email IS NOT NULL
               AND pg_catalog.btrim(pm.member_email) <> ''
               AND cp.value_norm = pg_catalog.lower(pg_catalog.btrim(pm.member_email))
             )
             OR (
               cp_member.value_norm IS NOT NULL
               AND pg_catalog.btrim(cp_member.value_norm) <> ''
               AND cp.value_norm = cp_member.value_norm
             )
           )
          WHERE pm.canonical_party_id = ${canonicalPartyCol}
            AND (
              EXISTS (
                SELECT 1
                FROM ludy_email.subscription sub
                WHERE sub.org_id = cp.org_id
                  AND sub.contact_point_id = cp.id
                  AND sub.status = 'unsubscribed'
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_email.sequence_enrollment se
                LEFT JOIN ludy_email.sequence seq
                  ON seq.org_id = se.org_id
                 AND seq.id = se.sequence_id
                WHERE se.org_id = cp.org_id
                  AND se.contact_point_id = cp.id
                  AND (
                    se.status IN ('paused', 'stopped_unsubscribed', 'stopped_suppressed')
                    OR (se.status = 'active' AND seq.status = 'paused')
                  )
              )
            )
        )`;
}

// Single-party check for Email sequence pause guard (#13305) and Email unsubscribe/stop status (#13463),
// matching both party cluster membership AND normalized email address across unmerged party records, as well as
// parent `sequence.status = 'paused'`. Lives in the kernel so CRM never names `ludy_email.*` directly (ADR-0031).
export async function partySequenceGuardBlocked(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  canonicalPartyId: string,
): Promise<'guard_paused' | 'suppressed' | null> {
  if (!ctx.installed('email')) return null;
  if (await isEmailSequenceGuardPaused(ctx)) return 'guard_paused';
  const { rows } = await sql<{
    has_paused: boolean;
    has_suppressed: boolean;
  }>`
    WITH members AS (
      SELECT p.id, p.email
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (
          p.id = ${canonicalPartyId}::uuid
          OR p.duplicate_of = ${canonicalPartyId}::uuid
          OR p.company_id = ${canonicalPartyId}::uuid
        )
    ),
    member_emails AS (
      SELECT DISTINCT pg_catalog.lower(pg_catalog.btrim(m.email)) AS email_norm
      FROM members m
      WHERE m.email IS NOT NULL AND pg_catalog.btrim(m.email) <> ''
      UNION
      SELECT DISTINCT cp.value_norm AS email_norm
      FROM members m
      JOIN ludy_kernel.contact_point cp
        ON cp.org_id = ${ctx.orgId}::uuid
       AND cp.party_id = m.id
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND cp.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp.value_norm) <> ''
    ),
    matched_cps AS (
      SELECT DISTINCT cp.id
      FROM ludy_kernel.contact_point cp
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.kind = 'email'
        AND cp.erased_at IS NULL
        AND (
          cp.party_id IN (SELECT id FROM members)
          OR (
            cp.value_norm IS NOT NULL
            AND cp.value_norm IN (SELECT email_norm FROM member_emails)
          )
        )
    )
    SELECT
      EXISTS (
        SELECT 1
        FROM matched_cps mc
        JOIN ludy_email.sequence_enrollment se
          ON se.org_id = ${ctx.orgId}::uuid
         AND se.contact_point_id = mc.id
        LEFT JOIN ludy_email.sequence seq
          ON seq.org_id = se.org_id
         AND seq.id = se.sequence_id
        WHERE se.status = 'paused'
           OR (se.status = 'active' AND seq.status = 'paused')
      ) AS has_paused,
      (
        EXISTS (
          SELECT 1
          FROM matched_cps mc
          JOIN ludy_email.subscription sub
            ON sub.org_id = ${ctx.orgId}::uuid
           AND sub.contact_point_id = mc.id
           AND sub.status = 'unsubscribed'
        )
        OR EXISTS (
          SELECT 1
          FROM matched_cps mc
          JOIN ludy_email.sequence_enrollment se
            ON se.org_id = ${ctx.orgId}::uuid
           AND se.contact_point_id = mc.id
           AND se.status IN ('stopped_unsubscribed', 'stopped_suppressed')
        )
      ) AS has_suppressed
  `.execute(ctx.trx);
  if (rows[0]?.has_paused) return 'guard_paused';
  if (rows[0]?.has_suppressed) return 'suppressed';
  return null;
}

// SQL predicate requiring at least one active, non-archived subscribed Email marketing topic on the canonical party
// cluster (#12846). Lives in the kernel so CRM never names `ludy_email.*` directly (ADR-0031, plan §5.4).
export function subscribedEmailMarketingSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  canonicalPartyCol: ReturnType<typeof sql.raw>,
): ReturnType<typeof sql> {
  if (!ctx.installed('email')) return sql`AND false`;
  return sql`
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.party pm_opt
      JOIN ludy_kernel.contact_point cp_opt
        ON cp_opt.org_id = ${ctx.orgId}::uuid
       AND cp_opt.party_id = pm_opt.id
       AND cp_opt.kind = 'email'
       AND cp_opt.erased_at IS NULL
       AND cp_opt.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp_opt.value_norm) <> ''
      JOIN ludy_email.subscription sub_opt
        ON sub_opt.org_id = cp_opt.org_id
       AND sub_opt.contact_point_id = cp_opt.id
       AND sub_opt.status = 'subscribed'
      JOIN ludy_email.topic tp_opt
        ON tp_opt.org_id = sub_opt.org_id
       AND tp_opt.id = sub_opt.topic_id
       AND tp_opt.archived_at IS NULL
      WHERE pm_opt.org_id = ${ctx.orgId}::uuid
        AND pm_opt.erased_at IS NULL
        AND COALESCE(pm_opt.duplicate_of, pm_opt.id) = ${canonicalPartyCol}
    )
  `;
}

// LATERAL join fragment resolving the preferred active subscribed marketing email contact_point (`sub_cp.contact_point_id`,
// `sub_cp.email`) for a canonical party cluster (#12846). Lives in the kernel so CRM never names `ludy_email.*` directly.
export function subscribedEmailMarketingLateralSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  canonicalPartyCol: ReturnType<typeof sql.raw>,
  preferredEmailCol: ReturnType<typeof sql.raw>,
): ReturnType<typeof sql> {
  if (!ctx.installed('email')) {
    return sql`JOIN LATERAL (SELECT NULL::uuid AS contact_point_id, NULL::text AS email WHERE false) sub_cp ON true`;
  }
  return sql`
    JOIN LATERAL (
      SELECT
        cp_opt.id AS contact_point_id,
        pg_catalog.btrim(cp_opt.value_norm) AS email
      FROM ludy_kernel.party pm_opt
      JOIN ludy_kernel.contact_point cp_opt
        ON cp_opt.org_id = ${ctx.orgId}::uuid
       AND cp_opt.party_id = pm_opt.id
       AND cp_opt.kind = 'email'
       AND cp_opt.erased_at IS NULL
       AND cp_opt.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp_opt.value_norm) <> ''
      JOIN ludy_email.subscription sub_opt
        ON sub_opt.org_id = cp_opt.org_id
       AND sub_opt.contact_point_id = cp_opt.id
       AND sub_opt.status = 'subscribed'
      JOIN ludy_email.topic tp_opt
        ON tp_opt.org_id = sub_opt.org_id
       AND tp_opt.id = sub_opt.topic_id
       AND tp_opt.archived_at IS NULL
      WHERE pm_opt.org_id = ${ctx.orgId}::uuid
        AND pm_opt.erased_at IS NULL
        AND COALESCE(pm_opt.duplicate_of, pm_opt.id) = ${canonicalPartyCol}
      ORDER BY
        (${preferredEmailCol} IS NOT NULL AND pg_catalog.btrim(${preferredEmailCol}) <> '' AND pg_catalog.lower(pg_catalog.btrim(cp_opt.value_norm)) = pg_catalog.lower(pg_catalog.btrim(${preferredEmailCol}))) DESC,
        (pm_opt.duplicate_of IS NULL) DESC,
        tp_opt.is_default DESC,
        sub_opt.updated_at DESC,
        cp_opt.id ASC
      LIMIT 1
    ) sub_cp ON true
  `;
}

// Resolves a single active subscribed marketing email contact point and topic for a canonical party (optionally pinned to
// `pinnedContactPointId`). Lives in the kernel so CRM never names `ludy_email.*` directly (#12846).
export async function resolveSubscribedMarketingTarget(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'appEnabled'>,
  canonicalPartyId: string,
  preferredEmail: string | null,
  pinnedContactPointId: string | null = null,
): Promise<{ contactPointId: string; topicId: string; email: string } | null> {
  if (!ctx.installed('email')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('email'))) return null;
  const preferredNorm = preferredEmail?.trim().toLowerCase() || null;
  const res = await sql<{
    contact_point_id: string;
    topic_id: string;
    email: string;
  }>`
    SELECT
      cp.id AS contact_point_id,
      s.topic_id,
      cp.value_norm AS email
    FROM ludy_kernel.party p
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = p.org_id
     AND cp.party_id = p.id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
     AND cp.value_norm IS NOT NULL
     AND pg_catalog.btrim(cp.value_norm) <> ''
    JOIN ludy_email.subscription s
      ON s.org_id = cp.org_id
     AND s.contact_point_id = cp.id
     AND s.status = 'subscribed'
    JOIN ludy_email.topic tp
      ON tp.org_id = s.org_id
     AND tp.id = s.topic_id
     AND tp.archived_at IS NULL
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.erased_at IS NULL
      AND COALESCE(p.duplicate_of, p.id) = ${canonicalPartyId}::uuid
      AND (${pinnedContactPointId}::uuid IS NULL OR cp.id = ${pinnedContactPointId}::uuid)
    ORDER BY
      (${preferredNorm !== null}::boolean AND pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = ${preferredNorm}) DESC,
      (p.duplicate_of IS NULL) DESC,
      tp.is_default DESC,
      s.updated_at DESC,
      cp.id ASC
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  if (!row) return null;
  return {
    contactPointId: row.contact_point_id,
    topicId: row.topic_id,
    email: row.email.trim(),
  };
}

// Resolves the canonical email contact_point to pass to `email.sequence.enroll` for a given Email sequence, distinguishing
// missing sequence, merged-duplicate subscription conflict, and missing email (#12846).
export async function resolveEmailSequenceContactPoint(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed'>,
  sequenceId: string,
  canonicalPartyId: string,
  preferredEmail: string | null,
): Promise<
  | { ok: true; contactPointId: string }
  | { ok: false; reason: 'sequence_not_found' | 'merged_subscription' | 'no_email' }
> {
  if (!ctx.installed('email')) return { ok: false, reason: 'sequence_not_found' };
  const seq = await ctx.trx
    .selectFrom('ludy_email.sequence')
    .select(['id', 'topic_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', sequenceId)
    .executeTakeFirst();
  if (!seq) return { ok: false, reason: 'sequence_not_found' };

  const preferredEmailNorm = preferredEmail?.trim().toLowerCase() || null;
  const subscribedCpRes = await sql<{ id: string }>`
    SELECT cp.id
    FROM ludy_kernel.contact_point cp
    JOIN ludy_email.subscription s
      ON s.org_id = cp.org_id
     AND s.contact_point_id = cp.id
     AND s.topic_id = ${seq.topic_id}::uuid
     AND s.status = 'subscribed'
    WHERE cp.org_id = ${ctx.orgId}::uuid
      AND cp.party_id = ${canonicalPartyId}::uuid
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND cp.value_norm IS NOT NULL
      AND pg_catalog.btrim(cp.value_norm) <> ''
    ORDER BY
      (${preferredEmailNorm !== null}::boolean AND pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = ${preferredEmailNorm}) DESC,
      s.updated_at DESC
    LIMIT 1
  `.execute(ctx.trx);

  if (subscribedCpRes.rows[0]) {
    return { ok: true, contactPointId: subscribedCpRes.rows[0].id };
  }

  const dupSubscribedRes = await sql<{ id: string }>`
    SELECT cp.id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = p.org_id
     AND cp.party_id = p.id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
     AND cp.value_norm IS NOT NULL
    JOIN ludy_email.subscription s
      ON s.org_id = cp.org_id
     AND s.contact_point_id = cp.id
     AND s.topic_id = ${seq.topic_id}::uuid
     AND s.status = 'subscribed'
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.duplicate_of = ${canonicalPartyId}::uuid
      AND p.erased_at IS NULL
    LIMIT 1
  `.execute(ctx.trx);
  if (dupSubscribedRes.rows[0]) {
    return { ok: false, reason: 'merged_subscription' };
  }

  const fallbackCp = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', canonicalPartyId)
    .where('kind', '=', 'email')
    .where('erased_at', 'is', null)
    .where('value_norm', 'is not', null)
    .orderBy('created_at', 'desc')
    .executeTakeFirst();
  if (!fallbackCp) return { ok: false, reason: 'no_email' };
  return { ok: true, contactPointId: fallbackCp.id };
}

export interface MailToSend {
  stream: MailStream;
  // The command that sends it and the record it is about.
  source: string;
  sourceId?: string | null;
  templateKey: string;
  to: string;
  subject?: string | null;
  // 'sending': the caller sends it now and records the outcome; 'queued': the worker sends it (step E1b).
  // suppressed: a mail the sender decided not to send (a cap of its own), recorded with errorCode.
  status: 'sending' | 'queued' | 'suppressed';
  errorCode?: string;
  messageIdDomain?: string | undefined;
  // The merge data the worker renders a queued mail from (never a secret); dropped 30 days after a final status.
  payload?: Readonly<Record<string, unknown>> | null;
}

export interface MailRecord {
  id: string;
  status: 'sending' | 'queued' | 'suppressed';
  messageIdHeader: string;
}

// Writes a batch of mail_message rows with batched hash and suppression lookups.
export async function batchCreateMailMessages(ctx: CommandContext, mails: readonly MailToSend[]): Promise<MailRecord[]> {
  if (mails.length === 0) return [];
  const normalized = mails.map((mail) => {
    const to = mail.to.trim().toLowerCase();
    // One mailbox: a list in this field would go to every address in it and slip past the suppression check, which hashes the whole string.
    if (!isMailAddress(to)) throw new DomainError('VALIDATION', 422, 'Địa chỉ email người nhận không hợp lệ');
    return { mail, to };
  });

  const hashesByTo = await mailAddressHashes(
    ctx,
    normalized.map((n) => n.to),
  );
  const uniqueHashes = [...new Set(hashesByTo.values())];
  const suppressionScopes = new Map<string, Set<MailScope>>();
  if (uniqueHashes.length > 0) {
    const liveRows = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['to_hash', 'scope'])
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', 'in', uniqueHashes)
      .where('lifted_at', 'is', null)
      .execute();
    for (const r of liveRows) {
      let set = suppressionScopes.get(r.to_hash);
      if (!set) {
        set = new Set();
        suppressionScopes.set(r.to_hash, set);
      }
      set.add(r.scope as MailScope);
    }
  }

  const marketingHashes = new Set<string>();
  for (const n of normalized) {
    if (n.mail.stream === 'marketing') {
      const h = hashesByTo.get(n.to)!;
      const scopes = suppressionScopes.get(h);
      if (!scopes?.has('all') && !scopes?.has('marketing')) {
        marketingHashes.add(h);
      }
    }
  }
  const softBounceSuppressed = new Set<string>();
  if (marketingHashes.size > 0) {
    const since = new Date(ctx.now.getTime() - SOFT_BOUNCE_PAUSE_MS - SOFT_BOUNCE_WINDOW_MS);
    const { rows: sbRows } = await sql<{ to_hash: string; at: Date }>`
      SELECT m.to_hash, e.occurred_at AS at
        FROM ludy_kernel.mail_event e
        JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND m.to_hash = ANY(${[...marketingHashes]}::text[])
         AND e.kind = 'bounce_soft'
         AND e.occurred_at >= ${since}
       ORDER BY m.to_hash, e.occurred_at`.execute(ctx.trx);
    const byHash = new Map<string, Date[]>();
    for (const r of sbRows) {
      let arr = byHash.get(r.to_hash);
      if (!arr) {
        arr = [];
        byHash.set(r.to_hash, arr);
      }
      arr.push(r.at);
    }
    for (const [h, ats] of byHash) {
      const paused = ats.some(
        (at, i) =>
          i >= SOFT_BOUNCE_LIMIT - 1 &&
          at.getTime() >= ctx.now.getTime() - SOFT_BOUNCE_PAUSE_MS &&
          at.getTime() - (ats[i - SOFT_BOUNCE_LIMIT + 1]?.getTime() ?? Number.NEGATIVE_INFINITY) < SOFT_BOUNCE_WINDOW_MS,
      );
      if (paused) softBounceSuppressed.add(h);
    }
  }

  const createdBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const records: MailRecord[] = [];
  const values = normalized.map(({ mail, to }) => {
    const hash = hashesByTo.get(to)!;
    const scopes = suppressionScopes.get(hash);
    const suppressed = Boolean(
      scopes?.has('all') || (mail.stream === 'marketing' && (scopes?.has('marketing') || softBounceSuppressed.has(hash))) || suppressionScopesForSource(mail.source).some((scope) => scopes?.has(scope)),
    );
    const status: MailRecord['status'] = suppressed ? 'suppressed' : mail.status;
    const id = randomUUID();
    const messageIdHeader = `<${randomUUID()}@${mail.messageIdDomain ?? deploymentMessageIdDomain ?? DEFAULT_MESSAGE_ID_DOMAIN}>`;
    records.push({ id, status, messageIdHeader });
    return {
      org_id: ctx.orgId,
      id,
      stream: mail.stream,
      source: mail.source,
      source_id: mail.sourceId ?? null,
      template_key: mail.templateKey,
      to_address: to,
      to_hash: hash,
      subject: mail.subject ?? null,
      payload: mail.payload ? JSON.stringify(mail.payload) : null,
      message_id_header: messageIdHeader,
      status,
      error_code: status === 'suppressed' && mail.status === 'suppressed' && mail.errorCode ? mail.errorCode.slice(0, 200) : null,
      created_by: createdBy,
    };
  });

  await ctx.trx.insertInto('ludy_kernel.mail_message').values(values).execute();
  return records;
}

// Writes the mail_message row for one mail, as suppressed when the address is suppressed for its stream.
export async function createMailMessage(ctx: CommandContext, mail: MailToSend): Promise<MailRecord> {
  const [record] = await batchCreateMailMessages(ctx, [mail]);
  return record!;
}

const zSource = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

// The source a caller of the two generic queue commands below may name (#5798). The Meetings mail sources (`meetings.morning`, `meetings.weekly`, the follow-up, summary-ready and tracked-word alert
// mails) are written only by their own commands: the morning briefing's render-time context takes a row with source `meetings.morning` and a member as proof that the mail is that member's briefing,
// so a generic command must not be able to mint one. Neither command has a route today; the refusal keeps it so if one is ever added.
const zCallerSource = zSource.refine((value) => !value.startsWith('meetings.'), 'reserved source');

export interface DirectMail {
  messageId: string;
  status: 'queued' | 'scheduled' | 'sending' | 'sent' | 'delivered' | 'bounced' | 'complained' | 'suppressed' | 'failed' | 'ambiguous' | 'cancelled';
  messageIdHeader: string;
  // The mail's VERP token (#539): sent over SMTP with the Return-Path bounce+<token>@INBOUND_DOMAIN, so a bounce
  // report names this mail.
  bounceToken: string | null;
}

// The mail a command just wrote for the request to send itself (the invite mail): the newest row of this source and
// record that the member created within DIRECT_RECORD_WINDOW_MS, or null. The request sends it only while it is
// 'sending'. Nobody else's rows: the address stays with the member who sent it.
export const directMailGet = defineQuery({
  name: 'kernel.mail.direct.get',
  input: z.object({ source: zSource, sourceId: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<DirectMail | null> => {
    if (ctx.actor.type !== 'user') return null;
    const row = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'status', 'message_id_header'])
      .where('org_id', '=', ctx.orgId)
      .where('source', '=', input.source)
      .where('source_id', '=', input.sourceId)
      .where('created_by', '=', ctx.actor.userId)
      .where('created_at', '>', new Date(Date.now() - DIRECT_RECORD_WINDOW_MS))
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;
    const { rows } = await sql<{ token: string | null }>`SELECT ludy_kernel.mail_bounce_token(${row.id}) AS token`.execute(ctx.trx);
    return { messageId: row.id, status: row.status, messageIdHeader: row.message_id_header, bounceToken: rows[0]?.token ?? null };
  },
});

// The outcome of a mail the request sent itself (the invite mail): only the member whose command created the row,
// only while it is 'sending', and only within DIRECT_RECORD_WINDOW_MS of its creation.
export const recordDirectMail = defineCommand({
  name: 'kernel.mail.record_direct',
  input: z.object({
    messageId: zId,
    outcome: z.enum(['sent', 'failed']),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .optional(),
    // The provider that took the mail, and the id it gave it (#539): its delivery events find the row by them.
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
    providerMessageId: z.string().min(1).max(255).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người gửi mới ghi được kết quả gửi thư');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'attempts'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('created_by', '=', ctx.actor.userId)
      .where('status', '=', 'sending')
      .where('created_at', '>', new Date(ctx.now.getTime() - DIRECT_RECORD_WINDOW_MS))
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy thư đang gửi');
    await ctx.trx
      .updateTable('ludy_kernel.mail_message')
      .set({
        status: input.outcome,
        attempts: row.attempts + 1,
        error_code: input.outcome === 'failed' ? (input.errorCode ?? 'SEND_FAILED') : null,
        sent_at: input.outcome === 'sent' ? ctx.now : null,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.outcome === 'sent' && input.providerMessageId ? { provider_message_id: input.providerMessageId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ message_id: row.id, outcome: input.outcome });
    return { messageId: row.id, status: input.outcome };
  },
});

const zMailAddress = z.email().max(320);
const zScope = z.enum(['all', 'marketing']);
// What a person may lift: the two they can add by hand and `followup`, which only a stop reply to a follow-up email makes (#12178).
const zLiftScope = z.enum(['all', 'marketing', 'followup']);

// An owner or admin stops mail to an address (the recipient asked, or the address is known to be wrong). Scope 'all'
// stops every mail but the ones a person asks for on the spot; 'marketing' only campaigns. Adding a live suppression
// again changes nothing.
export const addMailSuppression = defineCommand({
  name: 'kernel.mail.suppression.add',
  input: z.object({ email: zMailAddress, scope: zScope }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới chặn được địa chỉ');
    const hash = await mailAddressHash(ctx, input.email);
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.mail_suppression')
      .values({ org_id: ctx.orgId, to_hash: hash, scope: input.scope, reason: 'manual', created_by: ctx.actor.userId })
      .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) ctx.audit({ suppression_id: inserted.id, scope: input.scope });
    return { added: inserted !== undefined };
  },
});

// An owner or admin lifts a live suppression of an address, with a reason (R2: mail goes to that address again).
// A complaint is never lifted this way: only the recipient's own new opt-in may undo it (Email plan §3.3).
export const liftMailSuppression = defineCommand({
  name: 'kernel.mail.suppression.lift',
  input: z.object({ email: zMailAddress, scope: zLiftScope, reason: z.string().trim().min(1).max(500) }),
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới bỏ chặn được địa chỉ');
    const hash = await mailAddressHash(ctx, input.email);
    const live = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['id', 'reason'])
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', '=', hash)
      .where('scope', '=', input.scope)
      .where('lifted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!live) throw new DomainError('NOT_SUPPRESSED', 404, 'Địa chỉ này không bị chặn');
    if (live.reason === 'complaint') {
      throw new DomainError('MAIL_COMPLAINT_LIFT', 409, 'Người nhận đã báo thư là spam; chỉ chính họ đăng ký lại mới bỏ chặn được');
    }
    if (live.reason === 'erasure') {
      throw new DomainError('MAIL_ERASURE_LIFT', 409, 'Địa chỉ này đã bị xóa theo yêu cầu bảo vệ dữ liệu cá nhân và không thể bỏ chặn');
    }
    await ctx.trx
      .updateTable('ludy_kernel.mail_suppression')
      .set({ lifted_at: ctx.now, lifted_by: ctx.actor.userId, lift_reason: input.reason })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', live.id)
      .execute();
    ctx.audit({ suppression_id: live.id, scope: input.scope });
    return { lifted: true };
  },
});

// What an event does to its mail's status, when the move is one the mail may make (a bounce after a complaint, or
// an event for a mail still 'sending', leaves the status as it is; the event is recorded all the same).
const EVENT_STATUS: Partial<Record<MailEventKind, 'delivered' | 'bounced' | 'complained'>> = {
  delivered: 'delivered',
  bounce_hard: 'bounced',
  complaint: 'complained',
};
const STATUS_MOVES: Record<string, readonly string[]> = { sent: ['delivered', 'bounced', 'complained'], delivered: ['bounced', 'complained'] };

export type MailEventKind = 'delivered' | 'deferred' | 'bounce_hard' | 'bounce_soft' | 'complaint';

// One delivery event from the mail provider (#539, Email plan §3.3), recorded by the worker in the system context of
// the mail's org: the org was found from the stored mail, never from the payload. A replayed event (same provider
// and event id) changes nothing. A hard bounce suppresses all of the org's mail to the address; a complaint
// suppresses marketing (and marks the mail complained). Soft bounces are counted at send time (isSuppressed).
export const recordMailEvent = defineCommand({
  name: 'kernel.mail.event.record',
  input: z.object({
    messageId: zId,
    provider: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
    providerEventId: z.string().min(1).max(255),
    kind: z.enum(['delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint']),
    occurredAt: z.iso.datetime({ offset: true }),
    detail: z.record(z.string().max(32), z.string().max(64)).refine((d) => Object.keys(d).length <= 8),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const suppression =
      input.kind === 'bounce_hard' ? { scope: 'all' as const, reason: 'hard_bounce' as const } : input.kind === 'complaint' ? { scope: 'marketing' as const, reason: 'complaint' as const } : null;
    if (suppression) {
      // Acquire the 32-bucket mail_suppression advisory lock BEFORE locking mail_message,
      // matching personalDataErase's bucket -> mail_message lock order (to_hash is immutable).
      const mailPreview = await ctx.trx
        .selectFrom('ludy_kernel.mail_message')
        .select(['id', 'to_hash'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.messageId)
        .executeTakeFirst();
      if (!mailPreview) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy thư');
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended(
            'ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || ((('x' || pg_catalog.left(${mailPreview.to_hash}, 2))::bit(8)::int) & 31)::text,
            0
          )
        )
      `.execute(ctx.trx);
    }
    const mail = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'status', 'to_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!mail) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy thư');
    const event = await ctx.trx
      .insertInto('ludy_kernel.mail_event')
      .values({
        org_id: ctx.orgId,
        message_id: mail.id,
        provider: input.provider,
        provider_event_id: input.providerEventId,
        kind: input.kind,
        occurred_at: new Date(input.occurredAt),
        detail: JSON.stringify(input.detail),
      })
      .onConflict((oc) => oc.columns(['org_id', 'provider', 'provider_event_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!event) return { recorded: false, status: mail.status, suppressed: null };
    const next = EVENT_STATUS[input.kind];
    let status = mail.status;
    if (next && STATUS_MOVES[mail.status]?.includes(next)) {
      await ctx.trx
        .updateTable('ludy_kernel.mail_message')
        .set({ status: next, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', mail.id)
        .execute();
      status = next;
    }
    // A hard bounce (the address does not take mail) fails the reply it answered, though the mailer had accepted it.
    if (input.kind === 'bounce_hard') await settleConversationReply(ctx, mail.id, 'failed', 'BOUNCED');
    // A complaint (the customer marked it as spam) fails it too, though the mailer had taken it.
    if (input.kind === 'complaint') await settleConversationReply(ctx, mail.id, 'failed', 'COMPLAINED');
    let suppressed: 'all' | 'marketing' | null = null;
    if (suppression) {
      const added = await ctx.trx
        .insertInto('ludy_kernel.mail_suppression')
        .values({
          org_id: ctx.orgId,
          to_hash: mail.to_hash,
          scope: suppression.scope,
          reason: suppression.reason,
          source_message_id: mail.id,
          created_at: sql<Date>`pg_catalog.clock_timestamp()`,
        })
        .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (added) suppressed = suppression.scope;
    }
    ctx.audit({ message_id: mail.id, event_id: event.id, kind: input.kind, ...(suppressed ? { suppressed } : {}) });
    return { recorded: true, status, suppressed };
  },
});

export type MailRetrySafety = 'safe' | 'idempotent' | 'reconcile_only' | 'never';
// Sends of one transactional mail after an unknown outcome, the first included (ludy_kernel.mail_queued_due).
export const MAIL_MAX_ATTEMPTS = 3;
export const mailCallKey = (messageId: string, attempt: number) => `mail:${messageId}:${attempt}`;
const zProviderName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const zSafety = z.enum(['safe', 'idempotent', 'reconcile_only', 'never']);

function requireSystem(ctx: CommandContext): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình nền mới gửi được thư trong hàng đợi');
}

export type QueuedMailBegin =
  | { action: 'none'; reason: string }
  | { action: 'suppressed' }
  | {
      action: 'send';
      attempt: number;
      stream: MailStream;
      source: string;
      sourceId: string | null;
      templateKey: string;
      templateVersion: number;
      to: string;
      subject: string | null;
      payload: Record<string, unknown>;
      messageIdHeader: string;
      bounceToken: string | null;
      // The org's inbound token (#669): a template whose replies should reach the Inbox names the org's inbound address
      // as the Reply-To.
      inboundToken: string;
      // The org's conversation token (#2439): the Reply-To of an answer to a customer's mail; null before the address is issued.
      conversationToken: string | null;
    };

// A reply to an email conversation (#2439) is a mail of this queue, and its outcome is the outcome of the conversation message it carries: the mail's
// source names the command that queued it and its source id the message. What the mail's state says about the message: sent (the mailer took it),
// failed (refused, stopped by the suppression list, or bounced for good), unknown (the mailer may have taken it; never sent again blindly). The
// message only moves on from the states a mail outcome can follow, so a late event never undoes a settled one.
type SendState = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
const REPLY_FROM: Readonly<Record<'sent' | 'failed' | 'unknown', readonly SendState[]>> = {
  sent: ['queued', 'sending', 'unknown'],
  failed: ['queued', 'sending', 'unknown', 'sent'],
  unknown: ['queued', 'sending'],
};
async function settleConversationReply(ctx: CommandContext, mailId: string, state: 'sent' | 'failed' | 'unknown', code: string | null): Promise<void> {
  const mail = await ctx.trx.selectFrom('ludy_kernel.mail_message').select(['source', 'source_id', 'message_id_header']).where('org_id', '=', ctx.orgId).where('id', '=', mailId).executeTakeFirst();
  if (mail?.source !== 'kernel.conversation.reply' || !mail.source_id) return;
  const updated = await ctx.trx
    .updateTable('ludy_kernel.conversation_message')
    .set({ send_state: state, send_error_code: state === 'sent' ? null : (code ?? (state === 'failed' ? 'SEND_FAILED' : 'OUTCOME_UNKNOWN')) })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', mail.source_id)
    .where('direction', '=', 'out')
    // Only the mail the message now carries settles it: a late event of an earlier mail (a retry made a new one) must not undo the current one.
    .where('external_message_id', '=', mail.message_id_header)
    .where('send_state', 'in', [...REPLY_FROM[state]])
    .returning('id')
    .execute();
  if (state === 'sent' && updated.length > 0) {
    await recordReviewAskSentIfNeeded(ctx, mail.source_id);
  }
}

// A mail that cannot be sent leaves the queue as 'failed' with the reason, so no later pass picks it up again.
async function stop(ctx: CommandContext, messageId: string, again: boolean, reason: string): Promise<QueuedMailBegin> {
  if (!again) {
    await ctx.trx
      .updateTable('ludy_kernel.mail_message')
      .set({ status: 'failed', error_code: reason, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', messageId)
      .execute();
    await settleConversationReply(ctx, messageId, 'failed', reason);
  }
  return { action: 'none', reason };
}

// Deterministic hash pinning a mail attempt to its provider, BYO account, and outbound credential generation
// (or platform) so an ambiguous transactional send is only ever retried on the exact same team/key that owns
// the Idempotency-Key (#11940).
function mailAccountHash(provider: string, providerAccountId: string | null, credentialGeneration: number | null): string {
  const scope =
    providerAccountId !== null
      ? `mail-account:${provider}:${providerAccountId}:${credentialGeneration ?? 1}`
      : `mail-account:${provider}:platform`;
  return `sha256:${createHash('sha256').update(scope, 'utf8').digest('hex')}`;
}

const BYO_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface BeginQueuedMailOptions {
  readonly billingSnapshot?: ResourceQuotaSnapshotReader | undefined;
}

// The worker starts one send of a queued mail (or of a transactional one whose last send is unknown, when the mailer
// dedupes): the suppression list is read again, since an address may have bounced or been stopped since the mail was
// queued, then the mail becomes 'sending' and the call 'started', in this transaction, before the worker calls the
// mailer. Anything else (sent, being sent, marketing after an unknown outcome) is left as it is.
export function buildBeginQueuedMail(options?: BeginQueuedMailOptions) {
  return defineCommand({
  name: 'kernel.mail.queue.begin',
  input: z.object({
    messageId: zId,
    provider: zProviderName,
    safety: zSafety,
    providerAccountId: zId.nullable().optional().default(null),
    providerCredentialGeneration: z.number().int().min(1).nullable().optional().default(null),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<QueuedMailBegin> => {
    requireSystem(ctx);
    // Resolve commercial outbound email quota before acquiring FOR UPDATE or advisory locks (Section 3.5 / 4.4).
    const emailQuota = await resolveSoftHardQuota(options?.billingSnapshot, ctx.orgId, 'outboundEmailsPerMonth');
    const mail = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'stream', 'status', 'scheduled_at', 'attempts', 'source', 'source_id', 'template_key', 'template_version', 'to_address', 'to_hash', 'subject', 'payload', 'message_id_header'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!mail) return { action: 'none', reason: 'NOT_FOUND' };
    const again = mail.status === 'ambiguous';
    const isScheduled = mail.status === 'scheduled';
    if (mail.status !== 'queued' && !isScheduled && !again) return { action: 'none', reason: mail.status.toUpperCase() };
    if (isScheduled) {
      if (!mail.scheduled_at || mail.scheduled_at.getTime() > ctx.now.getTime()) {
        return { action: 'none', reason: 'NOT_DUE' };
      }
    }
    const accountHash = mailAccountHash(input.provider, input.providerAccountId, input.providerCredentialGeneration);
    if (again) {
      if (mail.stream === 'marketing') return { action: 'none', reason: 'MARKETING_NOT_REPEATED' };
      if (input.safety !== 'idempotent' && input.safety !== 'safe') return { action: 'none', reason: 'NOT_REPEATABLE' };
      if (mail.attempts >= MAIL_MAX_ATTEMPTS) return { action: 'none', reason: 'ATTEMPTS' };
      const prevCall = await ctx.trx
        .selectFrom('ludy_kernel.external_call')
        .select(['target', 'retry_safety', 'request_hash', 'started_at'])
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', mailCallKey(mail.id, mail.attempts))
        .executeTakeFirst();
      if (prevCall) {
        if (input.providerAccountId !== null && prevCall.retry_safety !== 'idempotent' && prevCall.retry_safety !== 'safe') {
          return { action: 'none', reason: 'NOT_REPEATABLE' };
        }
        if (prevCall.target !== input.provider) {
          return { action: 'none', reason: 'PROVIDER_CHANGED' };
        }
        if (prevCall.request_hash !== null ? prevCall.request_hash !== accountHash : input.providerAccountId !== null) {
          return { action: 'none', reason: 'ACCOUNT_CHANGED' };
        }
        if (input.providerAccountId !== null) {
          const firstCall =
            mail.attempts === 1
              ? prevCall
              : await ctx.trx
                  .selectFrom('ludy_kernel.external_call')
                  .select(['started_at'])
                  .where('org_id', '=', ctx.orgId)
                  .where('key', '=', mailCallKey(mail.id, 1))
                  .executeTakeFirst();
          const anchor = firstCall?.started_at ?? prevCall.started_at;
          if (ctx.now.getTime() - anchor.getTime() >= BYO_IDEMPOTENCY_TTL_MS) {
            return { action: 'none', reason: 'IDEMPOTENCY_EXPIRED' };
          }
        }
      }
    }
    if (!mail.to_address) return stop(ctx, mail.id, again, 'NO_ADDRESS');
    // Re-check Email app enablement, API deliverability guard, and verified sender domain
    // before dispatching External API mail (including messages scheduled up to 30 days ahead
    // and ambiguous retries: always mark 'failed' on MODULE_OFF / SENDER_DOMAIN_NOT_VERIFIED
    // so an ambiguous row never loops indefinitely in the global mail_queued_due sweep).
    if (mail.source === 'email.api_v1') {
      const emailOn = ctx.appEnabled ? await ctx.appEnabled('email') : ctx.installed('email');
      if (!emailOn) {
        return stop(ctx, mail.id, false, 'MODULE_OFF');
      }
      const apiGuard = await ctx.trx
        .selectFrom('ludy_email.marketing_setting')
        .select(['api_guard_paused_at'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      if (apiGuard?.api_guard_paused_at) {
        return { action: 'none', reason: 'API_GUARD_PAUSED' };
      }
      if (mail.source_id) {
        const keyCheck = await sql<{ revoked: boolean }>`
          SELECT ludy_kernel.api_key_revoked_without_rotation(${ctx.orgId}::uuid, ${mail.source_id}::uuid) AS revoked
        `.execute(ctx.trx);
        if (keyCheck.rows[0]?.revoked === true) {
          return stop(ctx, mail.id, false, 'API_KEY_REVOKED');
        }
      }
      const rawApiPayload =
        mail.payload && typeof mail.payload === 'object' && !Array.isArray(mail.payload)
          ? (mail.payload as Record<string, unknown>)
          : {};
      const senderDomainIdParsed = zId.safeParse(rawApiPayload.senderDomainId);
      if (senderDomainIdParsed.success) {
        const domainRow = await ctx.trx
          .selectFrom('ludy_email.sender_domain')
          .select(['status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', senderDomainIdParsed.data)
          .executeTakeFirst();
        if (!domainRow || domainRow.status !== 'verified') {
          return stop(ctx, mail.id, false, 'SENDER_DOMAIN_NOT_VERIFIED');
        }
      }
    }
    const rawPayload = mail.payload && typeof mail.payload === 'object' && !Array.isArray(mail.payload) ? (mail.payload as Record<string, unknown>) : {};
    const cpParse = zId.safeParse(rawPayload.contactPointId);
    const payloadCpId = cpParse.success ? cpParse.data : null;
    const topicParse = zId.safeParse(rawPayload.topicId);
    const payloadTopicId = topicParse.success ? topicParse.data : null;
    let appDisabled = false;
    let topicNotSubscribed = false;
    if (mail.stream === 'marketing' && payloadCpId && payloadTopicId) {
      const emailOn = ctx.appEnabled ? await ctx.appEnabled('email') : ctx.installed('email');
      if (!emailOn) {
        appDisabled = true;
      } else {
        const subRow = await ctx.trx
          .selectFrom('ludy_email.subscription as s')
          .innerJoin('ludy_kernel.contact_point as cp', (join) =>
            join.onRef('cp.org_id', '=', 's.org_id').onRef('cp.id', '=', 's.contact_point_id'),
          )
          .select(['s.status', 'cp.value_norm'])
          .where('s.org_id', '=', ctx.orgId)
          .where('s.contact_point_id', '=', payloadCpId)
          .where('s.topic_id', '=', payloadTopicId)
          .where('cp.kind', '=', 'email')
          .where('cp.erased_at', 'is', null)
          .where('cp.value_norm', 'is not', null)
          .executeTakeFirst();
        if (
          subRow?.status !== 'subscribed' ||
          !subRow.value_norm ||
          (await mailAddressHash(ctx, subRow.value_norm)) !== mail.to_hash
        ) {
          topicNotSubscribed = true;
        }
      }
    }
    if (appDisabled || topicNotSubscribed || (await isSuppressed(ctx, mail.to_hash, mail.stream, ctx.now, mail.source))) {
      // A queued mail is stopped before any call; one whose last send is unknown is not tried again.
      const suppressCode = appDisabled ? 'MODULE_OFF' : topicNotSubscribed ? 'UNSUBSCRIBED_TOPIC' : 'SUPPRESSED';
      const suppressionCode = appDisabled ? 'email_app_disabled' : topicNotSubscribed ? 'topic_unsubscribed' : null;
      await ctx.trx
        .updateTable('ludy_kernel.mail_message')
        .set(
          again
            ? { status: 'failed', error_code: suppressCode, updated_at: ctx.now }
            : { status: 'suppressed', ...(appDisabled || topicNotSubscribed ? { error_code: suppressCode } : {}), updated_at: ctx.now },
        )
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', mail.id)
        .execute();
      await settleConversationReply(ctx, mail.id, 'failed', suppressCode);
      ctx.audit({
        message_id: mail.id,
        outcome: 'suppressed',
        ...(suppressionCode ? { suppression_code: suppressionCode } : {}),
      });
      return { action: 'suppressed' };
    }
    // Enforce commercial monthly outbound email quota (Issue #12738 Slice 1E, Section 4.4) for non-exempt streams/templates.
    // Security-critical system emails (stream = 'system', OTP, verification, abuse deferral) bypass commercial caps.
    if (emailQuota !== null && !again && !isCommercialEmailQuotaExempt(mail.stream, mail.template_key, mail.source)) {
      await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy.email_quota', ctx.orgId.toLowerCase()));
      const usedThisMonth = await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, {
        includeQueued: false,
        excludeMessageId: mail.id,
      });
      if (emailQuota.hard !== null && usedThisMonth >= emailQuota.hard) {
        return stop(ctx, mail.id, false, 'QUOTA_EXCEEDED');
      }
      if (emailQuota.soft !== null && usedThisMonth + 1 >= emailQuota.soft) {
        await notifyQuotaSoftWarning(ctx, {
          resource: 'outbound_emails',
          period: vietnamMonthBounds(ctx.now).period,
          limit: emailQuota.soft,
          current: usedThisMonth + 1,
        });
      }
    }
    const attempt = mail.attempts + 1;
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.external_call')
      .values({
        org_id: ctx.orgId,
        key: mailCallKey(mail.id, attempt),
        module: 'kernel',
        target: input.provider,
        step: 'mail_send',
        retry_safety: input.safety,
        request_hash: accountHash,
        started_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) return stop(ctx, mail.id, again, 'CALL_EXISTS');
    await ctx.trx
      .updateTable('ludy_kernel.mail_message')
      .set({ status: 'sending', attempts: attempt, provider: input.provider, error_code: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mail.id)
      .execute();
    const { rows } = await sql<{ token: string | null }>`SELECT ludy_kernel.mail_bounce_token(${mail.id}) AS token`.execute(ctx.trx);
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['inbound_token', 'conversation_token']).where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    const payload = mail.payload && typeof mail.payload === 'object' && !Array.isArray(mail.payload) ? (mail.payload as Record<string, unknown>) : {};
    return {
      action: 'send',
      attempt,
      stream: mail.stream,
      source: mail.source,
      sourceId: mail.source_id,
      templateKey: mail.template_key,
      templateVersion: mail.template_version,
      to: mail.to_address,
      subject: mail.subject,
      payload,
      messageIdHeader: mail.message_id_header,
      bounceToken: rows[0]?.token ?? null,
      inboundToken: tenant.inbound_token,
      conversationToken: tenant.conversation_token,
    };
  },
  });
}

export const beginQueuedMail = buildBeginQueuedMail();

// What a refusal from the mailer means for external_call.error_kind.
const CALL_ERROR_KIND = {
  invalid_recipient: 'bad_request',
  suppressed_by_provider: 'bad_request',
  rate_limited: 'rate_limited',
  auth: 'permission',
  unverified_sender: 'permission',
  bad_request: 'bad_request',
  transient: 'transient',
} as const;

// The outcome of one send the worker started (kernel.mail.queue.begin), for that attempt only: 'sent' with the
// provider's id, 'failed' with a code, or 'ambiguous' when the mailer may have taken it (a timeout, an unknown
// answer, a send lost with its worker). A refusal naming the recipient as invalid is a hard bounce, and one the
// provider makes from its own suppression list a provider stop: both stop the org's mail to the address.
export const recordQueuedMail = defineCommand({
  name: 'kernel.mail.queue.record',
  input: z.object({
    messageId: zId,
    attempt: z.number().int().min(1).max(1000),
    outcome: z.enum(['sent', 'failed', 'ambiguous']),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .optional(),
    errorKind: z
      .enum(['invalid_recipient', 'suppressed_by_provider', 'rate_limited', 'auth', 'unverified_sender', 'bad_request', 'transient'])
      .optional(),
    suppressionScope: z.enum(['all', 'marketing']).optional(),
    providerMessageId: z.string().min(1).max(255).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const stop =
      input.outcome === 'failed' && input.errorKind === 'invalid_recipient'
        ? ('hard_bounce' as const)
        : input.outcome === 'failed' && input.errorKind === 'suppressed_by_provider'
          ? ('provider' as const)
          : null;
    if (stop) {
      // Acquire the 32-bucket mail_suppression advisory lock BEFORE locking mail_message,
      // matching personalDataErase's bucket -> mail_message lock order (to_hash is immutable).
      const mailPreview = await ctx.trx
        .selectFrom('ludy_kernel.mail_message')
        .select(['id', 'to_hash'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.messageId)
        .where('status', '=', 'sending')
        .where('attempts', '=', input.attempt)
        .executeTakeFirst();
      if (!mailPreview) return { recorded: false };
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended(
            'ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || ((('x' || pg_catalog.left(${mailPreview.to_hash}, 2))::bit(8)::int) & 31)::text,
            0
          )
        )
      `.execute(ctx.trx);
    }
    const mail = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'to_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('status', '=', 'sending')
      .where('attempts', '=', input.attempt)
      .forUpdate()
      .executeTakeFirst();
    if (!mail) return { recorded: false };
    const sent = input.outcome === 'sent';
    await ctx.trx
      .updateTable('ludy_kernel.mail_message')
      .set({
        status: input.outcome,
        error_code: sent ? null : (input.errorCode ?? (input.outcome === 'failed' ? 'SEND_FAILED' : 'OUTCOME_UNKNOWN')),
        ...(sent ? { sent_at: ctx.now } : {}),
        ...(sent && input.providerMessageId ? { provider_message_id: input.providerMessageId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mail.id)
      .execute();
    await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set(
        sent
          ? { state: 'succeeded', external_ref: input.providerMessageId ?? null, finished_at: ctx.now, updated_at: ctx.now }
          : input.outcome === 'failed'
            ? { state: 'failed', error_kind: input.errorKind ? CALL_ERROR_KIND[input.errorKind] : 'unknown', error_code: input.errorCode ?? 'SEND_FAILED', finished_at: ctx.now, updated_at: ctx.now }
            : { state: 'ambiguous', error_kind: 'unknown', error_code: input.errorCode ?? 'OUTCOME_UNKNOWN', updated_at: ctx.now },
      )
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', mailCallKey(mail.id, input.attempt))
      .where('state', 'in', ['started', 'ambiguous'])
      .execute();
    if (stop) {
      const scope =
        input.errorKind === 'suppressed_by_provider' && input.suppressionScope === 'marketing' ? ('marketing' as const) : ('all' as const);
      await ctx.trx
        .insertInto('ludy_kernel.mail_suppression')
        .values({
          org_id: ctx.orgId,
          to_hash: mail.to_hash,
          scope,
          reason: stop,
          source_message_id: mail.id,
          created_at: sql<Date>`pg_catalog.clock_timestamp()`,
        })
        .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
        .execute();
    }
    await settleConversationReply(ctx, mail.id, input.outcome === 'ambiguous' ? 'unknown' : input.outcome, input.errorCode ?? null);
    ctx.audit({ message_id: mail.id, attempt: input.attempt, outcome: input.outcome, ...(stop ? { suppressed: stop } : {}) });
    return { recorded: true };
  },
});

// Mail to the org's own contact (#669): the address an owner or admin set in Settings (tenant.contact_email), never
// one the caller names, so a module's command can queue mail for its org without being able to mail anyone else. Run
// by module commands through ctx.run (Finance's request for missing invoices, and its monthly reminder in the system
// context), never routed to the API. The worker renders the mail from templateKey and payload (apps/kernel/src
// mail-templates.ts).
export const CONTACT_MAIL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
// Merge data of one queued mail, as JSON.
export const MAIL_PAYLOAD_MAX_BYTES = 64 * 1024;

export const queueContactMail = defineCommand({
  name: 'kernel.mail.contact.queue',
  input: z.object({
    source: zCallerSource,
    sourceId: zId.optional(),
    templateKey: zSource,
    // One line: a subject never carries a line break or a control character.
    subject: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), 'one line'),
    payload: z.record(z.string().max(64), z.unknown()).refine((p) => Buffer.byteLength(JSON.stringify(p), 'utf8') <= MAIL_PAYLOAD_MAX_BYTES, 'too large'),
  }),
  // A mail queued to a contact is an effect outside Ludy (plan §4.7: a send derives at least R2; coordinator
  // decision on #1563, 2026-10-26): an agent may not queue one without review.
  risk: 'R2',
  sideEffect: 'external',
  access: CONTACT_MAIL_ROLES,
  handler: async (ctx, input) => {
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('contact_email').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    if (!tenant.contact_email) {
      throw new DomainError('CONTACT_EMAIL_REQUIRED', 409, 'Công ty chưa có email liên hệ; chủ sở hữu hoặc quản trị viên nhập email này trong Cài đặt');
    }
    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: input.source,
      sourceId: input.sourceId ?? null,
      templateKey: input.templateKey,
      to: tenant.contact_email,
      subject: input.subject,
      payload: input.payload,
      status: 'queued',
    });
    ctx.audit({ message_id: mail.id, status: mail.status, source: input.source });
    return { messageId: mail.id, status: mail.status as 'queued' | 'suppressed' };
  },
});

// Internal helper command for modules (without direct kernel DB imports) to queue one transactional email per
// deliverable org member in `userIds`, respecting mail suppressions and never exposing email addresses in audit rows.
export const queueMemberMail = defineCommand({
  name: 'kernel.mail.members.queue',
  input: z.object({
    userIds: z.array(zId).min(1).max(200),
    source: zCallerSource,
    sourceId: zId.optional(),
    templateKey: zSource,
    subject: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), 'one line'),
    payload: z.record(z.string().max(64), z.unknown()).refine((p) => Buffer.byteLength(JSON.stringify(p), 'utf8') <= MAIL_PAYLOAD_MAX_BYTES, 'too large'),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: CONTACT_MAIL_ROLES,
  handler: async (ctx, input) => {
    const requestedIds = [...new Set(input.userIds)];
    const { rows } = await sql<{ user_id: string; email: string | null }>`
      SELECT user_id, email FROM ludy_kernel.member_profiles(${requestedIds}::uuid[])`.execute(ctx.trx);
    const emailByUser = new Map<string, string>();
    for (const row of rows) {
      const normalized = row.email?.trim().toLowerCase() ?? '';
      if (normalized && isMailAddress(normalized)) emailByUser.set(row.user_id, normalized);
    }
    const seenEmails = new Set<string>();
    const mailedUserIds: string[] = [];
    let sentCount = 0;
    let skippedCount = 0;
    for (const uid of requestedIds) {
      const address = emailByUser.get(uid);
      if (!address || seenEmails.has(address)) {
        skippedCount += 1;
        continue;
      }
      seenEmails.add(address);
      const mail = await createMailMessage(ctx, {
        stream: 'transactional',
        source: input.source,
        sourceId: input.sourceId ?? null,
        templateKey: input.templateKey,
        to: address,
        subject: input.subject,
        payload: input.payload,
        status: 'queued',
      });
      if (mail.status === 'queued') {
        sentCount += 1;
        mailedUserIds.push(uid);
      } else {
        skippedCount += 1;
      }
    }
    ctx.audit({
      source: input.source,
      templateKey: input.templateKey,
      requestedCount: requestedIds.length,
      sentCount,
      skippedCount,
    });
    return { sentCount, skippedCount, mailedUserIds };
  },
});

export const queueRoadmapShippedMail = defineCommand({
  name: 'kernel.mail.roadmap_shipped.queue',
  input: z.object({
    announcementId: zId,
    subscriberId: zId,
    to: z.string().trim().min(3).max(320),
    subject: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), 'one line'),
    payload: z.record(z.string().max(64), z.unknown()).refine((p) => Buffer.byteLength(JSON.stringify(p), 'utf8') <= MAIL_PAYLOAD_MAX_BYTES, 'too large'),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ status: 'queued' | 'suppressed' | 'already_queued'; messageId: string }> => {
    requireSystem(ctx);
    const to = input.to.trim().toLowerCase();
    if (!isMailAddress(to)) {
      throw new DomainError('VALIDATION', 422, 'Địa chỉ email người nhận không hợp lệ');
    }
    const hash = await mailAddressHash(ctx, to);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('source', '=', ROADMAP_SHIPPED_MAIL_SOURCE)
      .where('source_id', '=', input.announcementId)
      .where('to_hash', '=', hash)
      .executeTakeFirst();
    if (existing) {
      ctx.audit({ announcementId: input.announcementId, subscriberId: input.subscriberId, messageId: existing.id, outcome: 'already_queued' });
      return { status: 'already_queued', messageId: existing.id };
    }

    const mail = await createMailMessage(ctx, {
      stream: 'marketing',
      source: ROADMAP_SHIPPED_MAIL_SOURCE,
      sourceId: input.announcementId,
      templateKey: ROADMAP_SHIPPED_MAIL_TEMPLATE,
      to,
      subject: input.subject,
      payload: input.payload,
      status: 'queued',
    });
    ctx.audit({ announcementId: input.announcementId, subscriberId: input.subscriberId, messageId: mail.id, outcome: mail.status });
    return { status: mail.status === 'queued' ? 'queued' : 'suppressed', messageId: mail.id };
  },
});

// SYSTEM-only internal read used by the Engage wake sweep outside `mcp_company` (`mcp_sealed_closed` hides
// `ludy_kernel.mail_suppression` from MCP contexts): returns only canonical party IDs that are opted out via
// `ludy_kernel.mail_suppression` (`all`/`marketing`) or `ludy_email.subscription` (`unsubscribed`), never hashes,
// addresses or raw rows (#6831).
export const mailSuppressedParties = defineQuery({
  name: 'kernel.mail.suppressed_parties',
  input: z.strictObject({
    partyIds: z.array(zId).max(500),
    includeFollowup: z.boolean().optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<{ suppressedPartyIds: string[] }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới dùng được truy vấn này');
    }
    const unique = [...new Set(input.partyIds)];
    if (unique.length === 0) return { suppressedPartyIds: [] };
    const scopes = input.includeFollowup ? ['all', 'followup', 'marketing'] : ['all', 'marketing'];
    const { rows } = await sql<{ canonical_party_id: string }>`
      WITH party_members AS (
        SELECT
          u.canonical_party_id,
          p.id AS member_party_id,
          p.email AS member_email
        FROM pg_catalog.unnest(${unique}::uuid[]) AS u(canonical_party_id)
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.erased_at IS NULL
         AND (COALESCE(p.duplicate_of, p.id) = u.canonical_party_id OR p.company_id = u.canonical_party_id)
      )
      SELECT DISTINCT canonical_party_id
      FROM (
        SELECT pm.canonical_party_id
        FROM party_members pm
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope = ANY(${scopes}::text[])
         AND pm.member_email IS NOT NULL
         AND pg_catalog.btrim(pm.member_email) <> ''
         AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
        UNION
        SELECT pm.canonical_party_id
        FROM party_members pm
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = ${ctx.orgId}::uuid
         AND cp.party_id = pm.member_party_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND pg_catalog.btrim(cp.value_norm) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope = ANY(${scopes}::text[])
         AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
        UNION
        SELECT pm.canonical_party_id
        FROM party_members pm
        JOIN ludy_kernel.conversation c
          ON c.org_id = ${ctx.orgId}::uuid
         AND c.party_id = pm.member_party_id
        INNER JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = ${ctx.orgId}::uuid
         AND ci.id = c.identity_id
         AND ci.erased_at IS NULL
         AND ci.provider = 'email'
         AND ci.external_user_id IS NOT NULL
         AND pg_catalog.btrim(ci.external_user_id) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope = ANY(${scopes}::text[])
         AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
      ) suppressed`.execute(ctx.trx);
    const suppressed = new Set(rows.map((r) => r.canonical_party_id));
    const unsubscribed = await unsubscribedEmailPartyIds(ctx, unique);
    for (const id of unsubscribed) suppressed.add(id);
    return { suppressedPartyIds: [...suppressed] };
  },
});

export function buildMailCommands(options?: BeginQueuedMailOptions) {
  return [
    recordDirectMail,
    addMailSuppression,
    liftMailSuppression,
    recordMailEvent,
    options?.billingSnapshot ? buildBeginQueuedMail(options) : beginQueuedMail,
    recordQueuedMail,
    queueRoadmapShippedMail,
  ];
}

export const mailCommands = buildMailCommands();
export const mailQueries = [directMailGet, mailSuppressedParties];
