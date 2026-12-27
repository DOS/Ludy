// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): 2-Way Sales Rep Mailbox Sync (network-free, AI-free CRM module layer).
//
// Invariants enforced here:
// - One write path: every state change commits inside Runtime.execute().
// - Zero network/AI calls inside modules/crm/src (enforced by job-egress invariant suite); all provider
//   OAuth/Gmail/Graph/Sandbox I/O lives in apps/kernel/src/rep-mailbox-adapters.ts and worker jobs.
// - Strict privacy fence: ONLY ingest messages matching an existing non-erased CRM Contact; drop excluded
//   domains/addresses and internal org member domains/addresses BEFORE storage.
// - Strict HTML sanitization: strip scripts/styles/iframes/tags/dangerous schemes to safe plain text before storage.
// - Visibility isolation: per-message 'shared_with_crm' vs 'private_to_rep' backed by restrictive RLS.
// - Dy proposals are always tainted=true, never auto-send emails, and require explicit human approval.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { FREE_MAIL_DOMAINS } from './company-suggest.ts';
import {
  REP_MAILBOX_DIRECTIONS,
  REP_MAILBOX_EXCLUDED_MAX,
  REP_MAILBOX_PROPOSAL_CONFIDENCES,
  REP_MAILBOX_PROPOSAL_KINDS,
  REP_MAILBOX_STATUSES,
  plainLine,
  zId,
  zRepMailboxConnectionRef,
  zRepMailboxConnectionView,
  zRepMailboxContactEmailsInput,
  zRepMailboxDealEmailsInput,
  zRepMailboxDisconnectResult,
  zRepMailboxMessageView,
  zRepMailboxProposalApproveInput,
  zRepMailboxProposalDecisionResult,
  zRepMailboxProposalDismissInput,
  zRepMailboxProposalView,
  zRepMailboxProvider,
  zRepMailboxSendReplyInput,
  zRepMailboxSetPausedInput,
  zRepMailboxSetVisibilityInput,
  zRepMailboxSyncNowResult,
  zRepMailboxTimelineResult,
  zRepMailboxUpdateSettingsInput,
  zonedInstant,
  type RepMailboxConnectionView,
  type RepMailboxDeliveryStatus,
  type RepMailboxDirection,
  type RepMailboxDisconnectResult,
  type RepMailboxMessageView,
  type RepMailboxProposalConfidence,
  type RepMailboxProposalDecisionResult,
  type RepMailboxProposalKind,
  type RepMailboxProposalStatus,
  type RepMailboxProposalView,
  type RepMailboxProvider,
  type RepMailboxStatus,
  type RepMailboxSyncNowResult,
  type RepMailboxTimelineResult,
  type RepMailboxVisibility,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockPipeline } from './deals.ts';
import { ERASED_PARTY_NAME } from './hygiene.ts';
import { resolveCanonicalPartyClusterIds, resolveCanonicalPartyClusters } from './party-cluster.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const REP_MAILBOX_OAUTH_ATTEMPT_SECONDS = 600;
export const REP_MAILBOX_OAUTH_PROVIDERS = ['rep_mailbox_gmail', 'rep_mailbox_outlook'] as const;
export type RepMailboxOAuthProvider = (typeof REP_MAILBOX_OAUTH_PROVIDERS)[number];

export const REP_MAILBOX_SYNC_REQUESTED_EVENT = 'crm.rep_mailbox.sync_requested';
export const REP_MAILBOX_DISCONNECT_REQUESTED_EVENT = 'crm.rep_mailbox.disconnect_requested';
export const REP_MAILBOX_REPLY_REQUESTED_EVENT = 'crm.rep_mailbox.reply_requested';
export const REP_MAILBOX_MESSAGE_INGESTED_EVENT = 'crm.rep_mailbox.message_ingested';
export const EXTRACT_MAX_AGE_DAYS = 7;
// Matches v_mark in ludy_crm.rep_mailbox_private_erase and z_rep_mailbox_party_erased.
const ERASED_MAILBOX_MARKER = '[đã xoá]';

// Public consumer mailbox domains (reusing the CRM module's canonical list including Vietnamese providers
// such as vnn.vn and outlook.com.vn): an org member using a public provider must not cause every customer
// on that domain to be dropped as "internal", though the exact colleague email is always excluded.
const FREE_CONSUMER_DOMAINS = new Set(FREE_MAIL_DOMAINS);

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const STATE_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const KEY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
const dateOnlyOf = (value: Date | string | null): string | null => {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value);
  return s.length >= 10 ? s.slice(0, 10) : null;
};
const toTaskDueIso = (day: string | null | undefined): string | null =>
  !day ? null : new Date(zonedInstant('Asia/Ho_Chi_Minh', day, 17 * 60)).toISOString();

export function normalizeEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^<|>$/g, '');
  if (cleaned.length < 3 || cleaned.length > 254) return null;
  return EMAIL_RE.test(cleaned) ? cleaned : null;
}

export function extractEmailDomain(email: string | null | undefined): string | null {
  const norm = normalizeEmailAddress(email);
  if (!norm) return null;
  const at = norm.lastIndexOf('@');
  if (at < 1) return null;
  return norm.slice(at + 1);
}

/** Normalizes a user-configured exclusion entry (either a domain like "hr.acme.vn" or an exact email). */
export function normalizeExcludedEntry(raw: string): string | null {
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.includes('\u0000')) return null;
  if (cleaned.startsWith('@')) cleaned = cleaned.slice(1);
  if (cleaned.includes('@')) {
    return EMAIL_RE.test(cleaned) && cleaned.length <= 254 ? cleaned : null;
  }
  return DOMAIN_RE.test(cleaned) && cleaned.length <= 253 ? cleaned : null;
}

export function normalizeExcludedList(entries: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const norm = normalizeExcludedEntry(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= REP_MAILBOX_EXCLUDED_MAX) break;
  }
  return out;
}

/** Checks ONLY explicit user-configured excluded emails/domains (without internal org member sets). */
export function isEmailExplicitlyExcluded(rawEmail: string, excludedEntries: readonly string[]): boolean {
  const email = normalizeEmailAddress(rawEmail);
  if (!email) return true;
  const domain = extractEmailDomain(email);
  if (!domain) return true;

  for (const rawRule of excludedEntries) {
    const rule = normalizeExcludedEntry(rawRule);
    if (!rule) continue;
    if (rule.includes('@')) {
      if (email === rule) return true;
    } else if (domain === rule || domain.endsWith(`.${rule}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Privacy fence check: returns true if an email must be dropped before storage because it matches
 * an explicit excluded email/domain (or subdomain), an exact internal org member email, or a custom
 * internal company domain shared by org members.
 */
export function isEmailExcludedByPrivacyFence(
  rawEmail: string,
  internalMemberEmails: ReadonlySet<string>,
  internalCustomDomains: ReadonlySet<string>,
  excludedEntries: readonly string[],
): boolean {
  const email = normalizeEmailAddress(rawEmail);
  if (!email) return true;
  const domain = extractEmailDomain(email);
  if (!domain) return true;

  if (internalMemberEmails.has(email)) return true;
  if (internalCustomDomains.has(domain)) return true;
  for (const internalDomain of internalCustomDomains) {
    if (domain.endsWith(`.${internalDomain}`)) return true;
  }

  return isEmailExplicitlyExcluded(email, excludedEntries);
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeBasicHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (match, hex?: string, dec?: string, name?: string) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    }
    if (name) {
      const mapped = NAMED_HTML_ENTITIES[name.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return match;
  });
}

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      out += input[i];
    }
  }
  return out;
}

const DANGEROUS_BLOCK_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'noscript',
  'svg',
  'math',
  'template',
  'head',
]);

const NEWLINE_BLOCK_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'section',
  'article',
  'header',
  'footer',
]);

/** Bounds a string by UTF-16 code units (matching Zod `.max()`), never splitting a UTF-16 surrogate pair. */
function truncateUtf16(input: string, maxUnits: number): string {
  if (input.length <= maxUnits) return input;
  let end = maxUnits;
  if (end > 0) {
    const last = input.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return input.slice(0, end).trimEnd();
}

/**
 * Linear-time O(n) HTML-to-plain-text tokenizer: strips HTML comments, dangerous block elements
 * (`script`, `style`, `iframe`, `svg`, etc.), and all remaining tags without backtracking regexes,
 * decodes basic HTML entities, neutralizes dangerous URI schemes, removes control characters, and
 * bounds output by UTF-16 length (matching Zod schemas).
 */
export function sanitizeEmailHtmlToText(raw: string | null | undefined, maxChars = 20_000): string {
  if (!raw) return '';
  const src = String(raw).replaceAll('\0', '').replace(/\r\n?/g, '\n');
  // Lowercase ASCII only so string length and UTF-16 offsets stay 1:1 with `src`
  // (non-ASCII case folding such as Turkish dotted capital İ can expand code unit length).
  const lower = src.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const len = src.length;
  const parts: string[] = [];

  let i = 0;
  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      parts.push(src.slice(i));
      break;
    }
    if (lt > i) {
      parts.push(src.slice(i, lt));
    }

    // HTML comment: <!-- ... --> (unclosed comment drops to end in O(1)).
    if (src.startsWith('<!--', lt)) {
      const endComment = src.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      parts.push(' ');
      i = endComment + 3;
      continue;
    }

    // Parse optional leading '/' and tag name linearly.
    let p = lt + 1;
    let isClosing = false;
    if (p < len && src[p] === '/') {
      isClosing = true;
      p += 1;
    }
    const nameStart = p;
    while (p < len) {
      const code = lower.charCodeAt(p);
      const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
      if (!isAlphaNum) break;
      p += 1;
    }
    const tagName = lower.slice(nameStart, p);

    // Find tag closing '>' linearly; if none exists, no more '>' remain in the string so append the rest and finish in O(n).
    const gt = src.indexOf('>', p);
    if (gt === -1) {
      parts.push(' ', src.slice(lt + 1));
      break;
    }

    if (!isClosing && DANGEROUS_BLOCK_TAGS.has(tagName)) {
      // Self-closing dangerous tag (<svg ... />) skips only the tag; otherwise skip through matching </tagName>.
      const selfClosing = gt > lt && src[gt - 1] === '/';
      if (!selfClosing) {
        const closeNeedle = `</${tagName}`;
        let closeIdx = lower.indexOf(closeNeedle, gt + 1);
        while (closeIdx !== -1) {
          const after = closeIdx + closeNeedle.length;
          const nextCh = after < len ? lower[after] : '';
          if (nextCh === '>' || nextCh === ' ' || nextCh === '\t' || nextCh === '\n' || nextCh === '/') {
            const closeGt = src.indexOf('>', after);
            i = closeGt === -1 ? len : closeGt + 1;
            break;
          }
          closeIdx = lower.indexOf(closeNeedle, after);
        }
        if (closeIdx === -1) break;
        parts.push(' ');
        continue;
      }
    }

    if (NEWLINE_BLOCK_TAGS.has(tagName)) {
      parts.push('\n');
    } else {
      parts.push(' ');
    }
    i = gt + 1;
  }

  let text = parts.join('').replace(/[<>]/g, ' ');
  text = decodeBasicHtmlEntities(text);

  // Neutralize dangerous script/data schemes if present after entity decoding.
  text = text.replace(/\b(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, '');

  // Strip C0 control chars except tab and newline, normalize whitespace.
  text = stripControlChars(text)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return truncateUtf16(text, maxChars);
}

/**
 * Sanitizes human-authored plain-text email subjects and replies without stripping `<` / `>` characters
 * (preserving expressions like `a < b and c > d` or `<name@example.com>`).
 */
export function sanitizePlainEmailText(raw: string | null | undefined, maxChars = 12_000): string {
  if (!raw) return '';
  const normalized = stripControlChars(String(raw).replaceAll('\0', '').replace(/\r\n?/g, '\n')).trim();
  return truncateUtf16(normalized, maxChars);
}

export function buildEmailSnippet(bodyText: string, fallbackSubject = ''): string {
  const source = bodyText.trim() || fallbackSubject.trim();
  return plainLine(source, 280);
}

function requireHumanUser(ctx: Pick<CommandContext | QueryContext, 'actor'>): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới thao tác hộp thư bán hàng cá nhân');
  }
  return ctx.actor.userId;
}

function requireSystem(ctx: Pick<CommandContext | QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới được phép thực thi lệnh này');
  }
}

function mapOAuthDbError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('OAUTH_TOO_MANY')) {
    throw new DomainError('OAUTH_TOO_MANY', 429, 'Bạn tạo quá nhiều lượt kết nối hộp thư, hãy thử lại sau vài phút');
  }
  if (message.includes('OAUTH_STATE_UNKNOWN') || message.includes('OAUTH_STATE_INVALID')) {
    throw new DomainError('OAUTH_STATE_INVALID', 409, 'Lượt kết nối hộp thư không hợp lệ hoặc không thuộc tài khoản của bạn');
  }
  if (message.includes('OAUTH_STATE_USED')) {
    throw new DomainError('OAUTH_STATE_USED', 409, 'Lượt kết nối hộp thư này đã được dùng, hãy kết nối lại');
  }
  if (message.includes('OAUTH_STATE_EXPIRED')) {
    throw new DomainError('OAUTH_STATE_EXPIRED', 409, 'Lượt kết nối hộp thư đã hết hạn, hãy bắt đầu lại');
  }
  if (
    message.includes('OAUTH_FORBIDDEN') ||
    message.includes('CREDENTIAL_FORBIDDEN') ||
    message.includes('REP_MAILBOX_FORBIDDEN')
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác kết nối hộp thư này');
  }
  throw error;
}

interface ConnectionRow {
  id: string;
  member_id: string;
  provider: RepMailboxProvider;
  mailbox_email: string;
  display_name: string;
  scopes: string[];
  excluded_domains: unknown;
  default_visibility: RepMailboxVisibility;
  sync_cursor: string | null;
  status: RepMailboxStatus;
  status_reason: string | null;
  sandbox_mode: boolean;
  expires_at: Date | string | null;
  last_synced_at: Date | string | null;
  connected_at: Date | string;
  updated_at: Date | string;
}

interface MessageRow {
  id: string;
  connection_id: string | null;
  member_id: string;
  provider_message_id: string;
  reply_to_provider_message_id?: string | null;
  thread_id: string;
  contact_id: string;
  deal_id: string | null;
  direction: RepMailboxDirection;
  from_email: string;
  to_emails: string[];
  subject: string;
  snippet: string;
  body_text: string;
  sent_at: Date | string;
  visibility: RepMailboxVisibility;
  delivery_status: RepMailboxDeliveryStatus;
  send_error: string | null;
  created_at: Date | string;
}

interface ProposalRow {
  id: string;
  message_id: string;
  contact_id: string;
  deal_id: string | null;
  member_id: string;
  visibility: RepMailboxVisibility;
  kind: RepMailboxProposalKind;
  summary: string;
  proposed_task_title: string | null;
  proposed_due_date: Date | string | null;
  proposed_stage_id: string | null;
  proposed_stage_name?: string | null;
  confidence: RepMailboxProposalConfidence;
  tainted: boolean;
  actor_origin: 'ai' | 'system';
  status: RepMailboxProposalStatus;
  decided_at: Date | string | null;
  applied_task_id: string | null;
  created_at: Date | string;
}

function parseExcludedJson(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return normalizeExcludedList(raw.filter((v): v is string => typeof v === 'string'));
}

function toConnectionView(row: ConnectionRow): RepMailboxConnectionView {
  return zRepMailboxConnectionView.parse({
    id: row.id,
    provider: row.provider,
    mailboxEmail: row.mailbox_email,
    displayName: row.display_name,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    excludedDomains: parseExcludedJson(row.excluded_domains),
    defaultVisibility: row.default_visibility,
    status: row.status,
    statusReason: row.status_reason,
    sandboxMode: row.sandbox_mode,
    expiresAt: row.expires_at ? isoOf(row.expires_at) : null,
    lastSyncedAt: row.last_synced_at ? isoOf(row.last_synced_at) : null,
    connectedAt: isoOf(row.connected_at),
    updatedAt: isoOf(row.updated_at),
  });
}

function toMessageView(row: MessageRow, viewerUserId: string | null): RepMailboxMessageView {
  return zRepMailboxMessageView.parse({
    id: row.id,
    connectionId: row.connection_id,
    memberId: row.member_id,
    isOwn: viewerUserId !== null && row.member_id === viewerUserId,
    providerMessageId: row.provider_message_id,
    threadId: row.thread_id,
    contactId: row.contact_id,
    dealId: row.deal_id,
    direction: row.direction,
    fromEmail: row.from_email,
    toEmails: Array.isArray(row.to_emails) ? row.to_emails : [],
    subject: row.subject,
    snippet: row.snippet,
    bodyText: row.body_text,
    sentAt: isoOf(row.sent_at),
    visibility: row.visibility,
    deliveryStatus: row.delivery_status,
    sendError: row.send_error,
    createdAt: isoOf(row.created_at),
  });
}

function toProposalView(row: ProposalRow, viewerUserId: string | null): RepMailboxProposalView {
  return zRepMailboxProposalView.parse({
    id: row.id,
    messageId: row.message_id,
    contactId: row.contact_id,
    dealId: row.deal_id,
    memberId: row.member_id,
    isOwn: viewerUserId !== null && row.member_id === viewerUserId,
    visibility: row.visibility,
    kind: row.kind,
    summary: row.summary,
    proposedTaskTitle: row.proposed_task_title,
    proposedDueDate: dateOnlyOf(row.proposed_due_date),
    proposedStageId: row.proposed_stage_id,
    proposedStageName: row.proposed_stage_name ?? null,
    confidence: row.confidence,
    tainted: true,
    actorOrigin: row.actor_origin,
    status: row.status,
    decidedAt: row.decided_at ? isoOf(row.decided_at) : null,
    appliedTaskId: row.applied_task_id,
    createdAt: isoOf(row.created_at),
  });
}

async function loadInternalFenceSets(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor' | 'now'>,
): Promise<{ emails: Set<string>; customDomains: Set<string> }> {
  const emails = new Set<string>();
  const customDomains = new Set<string>();

  const register = (raw: string | null | undefined) => {
    const norm = normalizeEmailAddress(raw);
    if (!norm) return;
    emails.add(norm);
    const domain = extractEmailDomain(norm);
    if (domain && !FREE_CONSUMER_DOMAINS.has(domain)) {
      customDomains.add(domain);
    }
  };

  const [tenantRow, connRows, inviteRows, memberIdRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('contact_email')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_crm.rep_mailbox_connection')
      .select('mailbox_email')
      .where('org_id', '=', ctx.orgId)
      .where('sandbox_mode', '=', false)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.member_invite')
      .select('email')
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'pending')
      .where('expires_at', '>', ctx.now)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .execute(),
  ]);

  register(tenantRow?.contact_email);
  for (const c of connRows) register(c.mailbox_email);
  // Pending invites block only the invitee's exact email (never derive a company custom domain from
  // an invite, so a mistaken or revoked invite cannot poison a customer's domain).
  for (const inv of inviteRows) {
    const norm = normalizeEmailAddress(inv.email);
    if (norm) emails.add(norm);
  }

  // Resolve member emails solely through the sanctioned control-plane definers
  // (`ludy_kernel.member_emails` for system worker, `ludy_kernel.member_profiles` for app user)
  // because direct SELECT on `ludy_kernel.user_account` is revoked from tenant roles.
  const memberIds = [...new Set(memberIdRows.map((m) => m.user_id))];
  const CHUNK_SIZE = 200;
  for (let i = 0; i < memberIds.length; i += CHUNK_SIZE) {
    const chunk = memberIds.slice(i, i + CHUNK_SIZE);
    const { rows } =
      ctx.actor.type === 'system'
        ? await sql<{ email: string | null }>`
            SELECT email
              FROM ludy_kernel.member_emails(${chunk}::uuid[])
             WHERE email IS NOT NULL`.execute(ctx.trx)
        : await sql<{ email: string | null }>`
            SELECT email
              FROM ludy_kernel.member_profiles(${chunk}::uuid[])
             WHERE email IS NOT NULL`.execute(ctx.trx);
    for (const row of rows) register(row.email);
  }

  return { emails, customDomains };
}

// ============================================================================
// Commands
// ============================================================================

export const repMailboxOAuthBegin = defineCommand({
  name: 'crm.rep_mailbox.oauth_begin',
  input: z.strictObject({
    provider: z.enum(REP_MAILBOX_OAUTH_PROVIDERS),
    stateHash: z.string().regex(STATE_HASH_RE),
    codeVerifier: z.string().regex(CODE_VERIFIER_RE),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    requireHumanUser(ctx);
    const { rows } = await sql<{ id: string }>`
      SELECT ludy_crm.rep_mailbox_oauth_begin(
        ${input.provider},
        ${input.stateHash},
        ${input.codeVerifier},
        ${REP_MAILBOX_OAUTH_ATTEMPT_SECONDS}::integer
      ) AS id`
      .execute(ctx.trx)
      .catch(mapOAuthDbError);
    const attemptId = rows[0]?.id;
    if (!attemptId) throw new DomainError('INTERNAL', 500, 'Không thể khởi tạo phiên kết nối hộp thư');
    ctx.audit({ attemptId, provider: input.provider });
    return {
      attemptId,
      expiresAt: new Date(ctx.now.getTime() + REP_MAILBOX_OAUTH_ATTEMPT_SECONDS * 1000).toISOString(),
    };
  },
});

export const repMailboxOAuthConsume = defineCommand({
  name: 'crm.rep_mailbox.oauth_consume',
  input: z.strictObject({
    provider: z.enum(REP_MAILBOX_OAUTH_PROVIDERS),
    stateHash: z.string().regex(STATE_HASH_RE),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    requireHumanUser(ctx);
    const { rows } = await sql<{ code_verifier: string | null }>`
      SELECT code_verifier FROM ludy_crm.rep_mailbox_oauth_consume(${input.provider}, ${input.stateHash})`
      .execute(ctx.trx)
      .catch(mapOAuthDbError);
    const verifier = rows[0]?.code_verifier ?? null;
    if (!verifier) throw new DomainError('OAUTH_STATE_UNKNOWN', 409, 'Lượt kết nối hộp thư không hợp lệ');
    ctx.audit({ provider: input.provider });
    return { codeVerifier: verifier };
  },
});

const zRepMailboxConnectInput = z.strictObject({
  provider: zRepMailboxProvider,
  mailboxEmail: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200),
  scopes: z.array(z.string().min(1).max(200)).max(20),
  expiresAt: z.iso.datetime().nullable(),
  sandboxMode: z.boolean().default(false),
  credential: z
    .strictObject({
      keyId: z.string().regex(KEY_ID_RE),
      envelope: z.string().min(1).max(90_000).regex(BASE64_RE),
    })
    .nullable(),
});

export const repMailboxConnect = defineCommand({
  name: 'crm.rep_mailbox.connect',
  input: zRepMailboxConnectInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxConnectionView> => {
    const userId = requireHumanUser(ctx);
    const mailboxEmail = normalizeEmailAddress(input.mailboxEmail);
    if (!mailboxEmail) {
      throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email hộp thư không hợp lệ');
    }
    if (!input.sandboxMode && !input.credential) {
      throw new DomainError('CREDENTIAL_REQUIRED', 422, 'Thiếu thông tin xác thực hộp thư đã mã hóa');
    }

    // Lock membership FOR KEY SHARE before creating/updating connection (matches calendarConnect lock ordering).
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (!member || !EDITORS.includes(member.role as MemberRole)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền kết nối hộp thư trong tổ chức này');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`rep_mailbox:${ctx.orgId}:${userId}:${input.provider}`}, 0))`.execute(ctx.trx);

    // Refuse reconnecting the same mailbox while an async provider token revocation is still in flight
    // so Google's grant-wide revoke call cannot invalidate freshly issued OAuth tokens, and never let
    // sandbox mode overwrite an existing live connection (which would orphan its sealed credential).
    const existingConn = await ctx.trx
      .selectFrom('ludy_crm.rep_mailbox_connection')
      .select(['id', 'status', 'sandbox_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('member_id', '=', userId)
      .where('provider', '=', input.provider)
      .where('mailbox_email', '=', mailboxEmail)
      .forUpdate()
      .executeTakeFirst();
    if (existingConn?.status === 'disconnecting') {
      throw new DomainError(
        'MAILBOX_DISCONNECTING',
        409,
        'Hộp thư đang hoàn tất ngắt kết nối; vui lòng thử kết nối lại sau vài giây',
      );
    }
    if (input.sandboxMode && existingConn && !existingConn.sandbox_mode) {
      throw new DomainError(
        'MAILBOX_LIVE_EXISTS',
        409,
        'Hộp thư này đang kết nối thật; hãy ngắt kết nối trước khi chuyển sang chế độ thử nghiệm',
      );
    }

    const sandboxTransition = Boolean(existingConn?.sandbox_mode && !input.sandboxMode);
    let cancelledSandboxReplies = 0;
    if (sandboxTransition && existingConn) {
      const cancelledRows = await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_message')
        .set({
          delivery_status: 'send_failed',
          send_error: 'sandbox_transition_cancelled: Mailbox switched from sandbox to live mode before reply was sent',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('connection_id', '=', existingConn.id)
        .where('delivery_status', '=', 'pending_send')
        .returning('id')
        .execute();
      cancelledSandboxReplies = cancelledRows.length;
    }

    const displayName = plainLine(input.displayName, 200) || mailboxEmail;
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;

    const { rows } = await sql<ConnectionRow>`
      INSERT INTO ludy_crm.rep_mailbox_connection (
        org_id, member_id, provider, mailbox_email, display_name, scopes,
        status, status_reason, sandbox_mode, expires_at, connected_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${userId}::uuid,
        ${input.provider},
        ${mailboxEmail},
        ${displayName},
        ${input.scopes}::text[],
        'active',
        NULL,
        ${input.sandboxMode},
        ${expiresAt},
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, member_id, provider, mailbox_email) DO UPDATE
        SET display_name = EXCLUDED.display_name,
            scopes = EXCLUDED.scopes,
            status = 'active',
            status_reason = NULL,
            sandbox_mode = EXCLUDED.sandbox_mode,
            sync_cursor = CASE
              WHEN ludy_crm.rep_mailbox_connection.sandbox_mode IS DISTINCT FROM EXCLUDED.sandbox_mode THEN NULL
              ELSE ludy_crm.rep_mailbox_connection.sync_cursor
            END,
            expires_at = EXCLUDED.expires_at,
            connected_at = EXCLUDED.connected_at,
            updated_at = EXCLUDED.updated_at
      RETURNING id, member_id, provider, mailbox_email, display_name, scopes,
                excluded_domains, default_visibility, sync_cursor, status, status_reason,
                sandbox_mode, expires_at, last_synced_at, connected_at, updated_at`.execute(ctx.trx);

    const conn = rows[0];
    if (!conn) throw new DomainError('INTERNAL', 500, 'Không thể lưu kết nối hộp thư');

    if (input.credential) {
      await sql`
        SELECT ludy_crm.rep_mailbox_credential_put(
          ${conn.id}::uuid,
          ${input.credential.keyId},
          pg_catalog.decode(${input.credential.envelope}, 'base64')
        )`
        .execute(ctx.trx)
        .catch(mapOAuthDbError);
    }

    await ctx.emit(REP_MAILBOX_SYNC_REQUESTED_EVENT, { connectionId: conn.id });
    ctx.audit({
      connectionId: conn.id,
      provider: input.provider,
      sandboxMode: input.sandboxMode,
      ...(sandboxTransition ? { sandboxTransition: true, cancelledSandboxReplies } : {}),
    });
    return toConnectionView(conn);
  },
});

export const repMailboxUpdateSettings = defineCommand({
  name: 'crm.rep_mailbox.update_settings',
  input: zRepMailboxUpdateSettingsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxConnectionView> => {
    const userId = requireHumanUser(ctx);
    for (const raw of input.excludedDomains) {
      if (raw.trim() === '') continue;
      if (!normalizeExcludedEntry(raw)) {
        throw new DomainError(
          'INVALID_EXCLUDED_ENTRY',
          422,
          `Mục loại trừ không hợp lệ (${plainLine(raw, 80)}). Hãy nhập tên miền (ví dụ: bank.vn) hoặc địa chỉ email đầy đủ.`,
        );
      }
    }
    const normalizedExcluded = normalizeExcludedList(input.excludedDomains);

    const { rows } = await sql<ConnectionRow>`
      UPDATE ludy_crm.rep_mailbox_connection
         SET excluded_domains = ${JSON.stringify(normalizedExcluded)}::jsonb,
             default_visibility = ${input.defaultVisibility},
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
         AND member_id = ${userId}::uuid
         AND status <> 'disconnecting'
      RETURNING id, member_id, provider, mailbox_email, display_name, scopes,
                excluded_domains, default_visibility, sync_cursor, status, status_reason,
                sandbox_mode, expires_at, last_synced_at, connected_at, updated_at`.execute(ctx.trx);

    const conn = rows[0];
    if (!conn) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy kết nối hộp thư của bạn');
    }
    ctx.audit({
      connectionId: conn.id,
      excludedCount: normalizedExcluded.length,
      defaultVisibility: input.defaultVisibility,
    });
    return toConnectionView(conn);
  },
});

export const repMailboxSetPaused = defineCommand({
  name: 'crm.rep_mailbox.set_paused',
  input: zRepMailboxSetPausedInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxConnectionView> => {
    const userId = requireHumanUser(ctx);
    const nextStatus: RepMailboxStatus = input.paused ? 'paused' : 'active';

    const { rows } = await sql<ConnectionRow>`
      UPDATE ludy_crm.rep_mailbox_connection
         SET status = ${nextStatus},
             status_reason = NULL,
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
         AND member_id = ${userId}::uuid
         AND status IN ('active', 'paused')
      RETURNING id, member_id, provider, mailbox_email, display_name, scopes,
                excluded_domains, default_visibility, sync_cursor, status, status_reason,
                sandbox_mode, expires_at, last_synced_at, connected_at, updated_at`.execute(ctx.trx);

    const conn = rows[0];
    if (!conn) {
      throw new DomainError('MAILBOX_STATE_INVALID', 409, 'Không thể tạm dừng hoặc kích hoạt lại kết nối hộp thư ở trạng thái hiện tại');
    }
    if (!input.paused) {
      await ctx.emit(REP_MAILBOX_SYNC_REQUESTED_EVENT, { connectionId: conn.id });
    }
    ctx.audit({ connectionId: conn.id, status: nextStatus });
    return toConnectionView(conn);
  },
});

export const repMailboxSyncRequest = defineCommand({
  name: 'crm.rep_mailbox.sync_request',
  input: zRepMailboxConnectionRef,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxSyncNowResult> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.rep_mailbox_connection')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('member_id', '=', userId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy kết nối hộp thư của bạn');
    }
    if (existing.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư đang tạm dừng hoặc đã hết hạn xác thực, hãy kích hoạt lại trước khi đồng bộ');
    }
    await ctx.emit(REP_MAILBOX_SYNC_REQUESTED_EVENT, { connectionId: existing.id });
    ctx.audit({ connectionId: existing.id, queued: true });
    return zRepMailboxSyncNowResult.parse({ connectionId: existing.id, queued: true });
  },
});

export const repMailboxDisconnect = defineCommand({
  name: 'crm.rep_mailbox.disconnect',
  runsWhenOff: 'revokes a rep mailbox OAuth connection and drops sealed tokens even while CRM is off',
  input: zRepMailboxConnectionRef,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxDisconnectResult> => {
    const userId = requireHumanUser(ctx);
    const { rows } = await sql<{ id: string; sandbox_mode: boolean }>`
      SELECT id, sandbox_mode
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
         AND member_id = ${userId}::uuid
       FOR UPDATE`.execute(ctx.trx);
    const conn = rows[0];
    if (!conn) {
      throw new DomainError('MAILBOX_NOT_FOUND', 404, 'Không tìm thấy kết nối hộp thư của bạn');
    }

    // Fail any queued outbound replies on this connection immediately so they never strand in 'pending_send'
    // after connection_id becomes NULL on delete.
    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_message')
      .set({
        delivery_status: 'send_failed',
        send_error: 'Mailbox disconnected before reply was sent',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', conn.id)
      .where('delivery_status', '=', 'pending_send')
      .execute();

    if (conn.sandbox_mode) {
      await sql`SELECT ludy_crm.rep_mailbox_credential_drop(${conn.id}::uuid)`.execute(ctx.trx).catch(mapOAuthDbError);
      await ctx.trx
        .deleteFrom('ludy_crm.rep_mailbox_connection')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conn.id)
        .execute();
      ctx.audit({ connectionId: conn.id, status: 'disconnected', sandboxMode: true });
      return zRepMailboxDisconnectResult.parse({ connectionId: conn.id, status: 'disconnected' });
    }

    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_connection')
      .set({ status: 'disconnecting', status_reason: 'User disconnected', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conn.id)
      .execute();
    await ctx.emit(REP_MAILBOX_DISCONNECT_REQUESTED_EVENT, { connectionId: conn.id });
    ctx.audit({ connectionId: conn.id, status: 'disconnecting' });
    return zRepMailboxDisconnectResult.parse({ connectionId: conn.id, status: 'disconnecting' });
  },
});

export const repMailboxFinishDisconnect = defineCommand({
  name: 'crm.rep_mailbox.finish_disconnect',
  runsWhenOff: 'completes async OAuth revocation and deletes disconnecting mailbox credentials while CRM is off or offboarding',
  input: z.strictObject({
    connectionId: zId,
    mode: z.enum(['finish', 'mark_disconnecting']).optional(),
    revoked: z.boolean().optional(),
    reason: z.string().trim().min(1).max(120).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const { rows } = await sql<{ status: RepMailboxStatus }>`
      SELECT status
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
       FOR UPDATE`.execute(ctx.trx);
    const current = rows[0];
    if (input.mode === 'mark_disconnecting') {
      if (!current || (current.status !== 'active' && current.status !== 'paused' && current.status !== 'expired')) {
        ctx.audit({
          connectionId: input.connectionId,
          markedDisconnecting: false,
          skippedStatus: current?.status ?? 'missing',
        });
        return { connectionId: input.connectionId, deleted: false, markedDisconnecting: false };
      }
      const cause = input.reason === 'org_offboarding' ? 'org_offboarding' : 'member_removed';
      await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_message')
        .set({
          delivery_status: 'send_failed',
          send_error: 'Mailbox disconnected before reply was sent',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('connection_id', '=', input.connectionId)
        .where('delivery_status', '=', 'pending_send')
        .execute();
      await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_connection')
        .set({
          status: 'disconnecting',
          status_reason: cause,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      ctx.audit({
        connectionId: input.connectionId,
        markedDisconnecting: true,
        disconnectCause: cause,
      });
      return { connectionId: input.connectionId, deleted: false, markedDisconnecting: true };
    }
    if (!current || current.status !== 'disconnecting') {
      ctx.audit({ connectionId: input.connectionId, deleted: false, skippedStatus: current?.status ?? 'missing' });
      return { connectionId: input.connectionId, deleted: false, markedDisconnecting: false };
    }
    // Fail any pending_send replies (for example queued before orphan removal) before deleting the connection row.
    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_message')
      .set({
        delivery_status: 'send_failed',
        send_error: 'Mailbox disconnected before reply was sent',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', input.connectionId)
      .where('delivery_status', '=', 'pending_send')
      .execute();
    await sql`SELECT ludy_crm.rep_mailbox_credential_drop(${input.connectionId}::uuid)`.execute(ctx.trx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_crm.rep_mailbox_connection')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('status', '=', 'disconnecting')
      .returning('id')
      .executeTakeFirst();
    ctx.audit({
      connectionId: input.connectionId,
      deleted: Boolean(deleted),
      revoked: input.revoked ?? true,
    });
    return { connectionId: input.connectionId, deleted: Boolean(deleted), markedDisconnecting: false };
  },
});

export const repMailboxMarkConnection = defineCommand({
  name: 'crm.rep_mailbox.mark_connection',
  input: z.strictObject({
    connectionId: zId,
    expectedConnectedAt: z.iso.datetime().optional(),
    status: z.enum(REP_MAILBOX_STATUSES).optional(),
    statusReason: z.string().max(500).nullable().optional(),
    syncCursor: z.string().max(4096).nullable().optional(),
    lastSyncedAt: z.iso.datetime().nullable().optional(),
    expiresAt: z.iso.datetime().nullable().optional(),
    credential: z
      .strictObject({
        keyId: z.string().regex(KEY_ID_RE),
        envelope: z.string().min(1).max(90_000).regex(BASE64_RE),
      })
      .optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const { rows } = await sql<{ status: RepMailboxStatus; connected_at: Date | string }>`
      SELECT status, connected_at
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
       FOR UPDATE`.execute(ctx.trx);
    const current = rows[0];
    // Never overwrite a connection that transitioned away from active or was reconnected since the job started.
    if (
      !current ||
      current.status !== 'active' ||
      (input.expectedConnectedAt !== undefined && isoOf(current.connected_at) !== input.expectedConnectedAt)
    ) {
      ctx.audit({
        connectionId: input.connectionId,
        status: input.status ?? null,
        skippedStatus: current?.status ?? 'missing',
      });
      return { connectionId: input.connectionId, updated: false };
    }
    if (input.credential) {
      await sql`
        SELECT ludy_crm.rep_mailbox_credential_put(
          ${input.connectionId}::uuid,
          ${input.credential.keyId},
          pg_catalog.decode(${input.credential.envelope}, 'base64')
        )`.execute(ctx.trx);
    }
    const patch: Record<string, unknown> = { updated_at: ctx.now };
    if (input.status !== undefined) patch.status = input.status;
    if (input.statusReason !== undefined) patch.status_reason = input.statusReason;
    if (input.syncCursor !== undefined) patch.sync_cursor = input.syncCursor;
    if (input.lastSyncedAt !== undefined) patch.last_synced_at = input.lastSyncedAt ? new Date(input.lastSyncedAt) : null;
    if (input.expiresAt !== undefined) patch.expires_at = input.expiresAt ? new Date(input.expiresAt) : null;

    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_connection')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('status', '=', 'active')
      .execute();

    ctx.audit({ connectionId: input.connectionId, status: input.status ?? null, updated: true });
    return { connectionId: input.connectionId, updated: true };
  },
});

const zIncomingMailboxMessage = z.strictObject({
  providerMessageId: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256),
  direction: z.enum(REP_MAILBOX_DIRECTIONS),
  fromEmail: z.string().min(1).max(512),
  toEmails: z.array(z.string().min(1).max(512)).max(200),
  bccEmails: z.array(z.string().min(1).max(512)).max(200).optional(),
  recipientsTruncated: z.boolean().optional(),
  subject: z.string().max(1000).default(''),
  bodyHtml: z.string().max(120_000).nullable().optional(),
  bodyText: z.string().max(120_000).nullable().optional(),
  sentAt: z.iso.datetime(),
});

export const repMailboxIngestBatch = defineCommand({
  name: 'crm.rep_mailbox.ingest_batch',
  input: z.strictObject({
    connectionId: zId,
    expectedConnectedAt: z.iso.datetime().optional(),
    nextSyncCursor: z.string().max(4096).nullable().optional(),
    messages: z.array(zIncomingMailboxMessage).max(100),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const { rows: connRows } = await sql<{
      id: string;
      member_id: string;
      mailbox_email: string;
      excluded_domains: unknown;
      default_visibility: string;
      status: string;
      sandbox_mode: boolean;
      connected_at: Date | string;
    }>`
      SELECT id, member_id, mailbox_email, excluded_domains, default_visibility, status, sandbox_mode, connected_at
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid
       FOR UPDATE`.execute(ctx.trx);
    const conn = connRows[0];

    // Skip stale sync batches when the connection is no longer active or was reconnected since the job started.
    if (
      !conn ||
      conn.status !== 'active' ||
      (input.expectedConnectedAt !== undefined && isoOf(conn.connected_at) !== input.expectedConnectedAt)
    ) {
      return { ingested: 0, dropped: input.messages.length, queuedExtract: 0 };
    }

    if (input.messages.length === 0) {
      await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_connection')
        .set({
          ...(input.nextSyncCursor !== undefined ? { sync_cursor: input.nextSyncCursor } : {}),
          last_synced_at: ctx.now,
          status_reason: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conn.id)
        .execute();
      ctx.audit({ connectionId: conn.id, ingested: 0, dropped: 0, queuedExtract: 0 });
      return { ingested: 0, dropped: 0, queuedExtract: 0 };
    }

    const excludedEntries = parseExcludedJson(conn.excluded_domains);
    const internalFence = await loadInternalFenceSets(ctx);

    // Pre-filter candidate counterparty emails through the privacy fence so DB lookups stay strictly bounded.
    const candidateEmailSet = new Set<string>();
    const preparedMessages: Array<{
      msg: z.infer<typeof zIncomingMailboxMessage>;
      fromEmail: string;
      toEmails: string[];
      counterparties: string[];
    }> = [];
    let dropped = 0;
    let truncatedDropped = 0;

    for (const msg of input.messages) {
      // Fail closed whenever the provider adapter truncated recipient headers (> MAX_HEADER_PARSE_CHARS
      // or > 200 unique recipients) so an excluded domain or address beyond the cap can never slip into CRM or LLM.
      if (msg.recipientsTruncated === true) {
        dropped += 1;
        truncatedDropped += 1;
        continue;
      }
      const fromEmail = normalizeEmailAddress(msg.fromEmail);
      // Evaluate privacy exclusions against the FULL normalized To/Cc AND Bcc lists before truncating
      // toEmails to 50 for storage. Bcc addresses are NEVER persisted into to_emails or matched as CRM contacts.
      const allToEmails = [
        ...new Set(msg.toEmails.map(normalizeEmailAddress).filter((e): e is string => e !== null)),
      ];
      const allBccEmails = [
        ...new Set((msg.bccEmails ?? []).map(normalizeEmailAddress).filter((e): e is string => e !== null)),
      ];
      if (!fromEmail || allToEmails.length === 0) {
        dropped += 1;
        continue;
      }
      let counterparties: string[];
      if (msg.direction === 'inbound') {
        // Inbound: drop if sender is internal/excluded OR if any To/Cc/Bcc recipient matches the explicit blocklist.
        if (
          isEmailExcludedByPrivacyFence(fromEmail, internalFence.emails, internalFence.customDomains, excludedEntries) ||
          allToEmails.some((addr) => isEmailExplicitlyExcluded(addr, excludedEntries)) ||
          allBccEmails.some((addr) => isEmailExplicitlyExcluded(addr, excludedEntries))
        ) {
          dropped += 1;
          continue;
        }
        counterparties = [fromEmail];
      } else {
        // Outbound: drop if any To/Cc/Bcc recipient matches the explicit blocklist; ignore internal colleagues in To/Cc
        // so customer replies Cc'ing a manager still sync, and drop purely internal emails with no external To/Cc recipient.
        if (
          allToEmails.some((addr) => isEmailExplicitlyExcluded(addr, excludedEntries)) ||
          allBccEmails.some((addr) => isEmailExplicitlyExcluded(addr, excludedEntries))
        ) {
          dropped += 1;
          continue;
        }
        counterparties = allToEmails.filter(
          (addr) => !isEmailExcludedByPrivacyFence(addr, internalFence.emails, internalFence.customDomains, excludedEntries),
        );
        if (counterparties.length === 0) {
          dropped += 1;
          continue;
        }
      }
      for (const addr of counterparties) candidateEmailSet.add(addr);
      preparedMessages.push({ msg, fromEmail, toEmails: allToEmails.slice(0, 50), counterparties });
    }

    const candidateEmails = [...candidateEmailSet];
    const contactEmailMap = new Map<string, { partyId: string; isPerson: boolean }>();
    const openDealByParty = new Map<string, string>();
    const liveCanonicalIds = new Set<string>();

    if (candidateEmails.length > 0) {
      // Match both canonical contacts and merged duplicate records (COALESCE(duplicate_of, id) resolves to the
      // one-level canonical keeper enforced by party_duplicate_guard).
      const [partyRows, cpRows] = await Promise.all([
        sql<{ canonical_id: string; kind: string; email: string | null }>`
          SELECT COALESCE(duplicate_of, id) AS canonical_id, kind, email
            FROM ludy_kernel.party
           WHERE org_id = ${ctx.orgId}::uuid
             AND erased_at IS NULL
             AND email IS NOT NULL
             AND pg_catalog.lower(email) = ANY(${candidateEmails}::text[])`.execute(ctx.trx),
        sql<{ canonical_id: string; kind: string; value_norm: string | null }>`
          SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id, p.kind, cp.value_norm
            FROM ludy_kernel.contact_point cp
            JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
           WHERE cp.org_id = ${ctx.orgId}::uuid
             AND cp.kind = 'email'
             AND cp.erased_at IS NULL
             AND cp.value_norm = ANY(${candidateEmails}::text[])
             AND p.erased_at IS NULL`.execute(ctx.trx),
      ]);

      const registerContact = (emailRaw: string | null, canonicalId: string, kind: string) => {
        const norm = normalizeEmailAddress(emailRaw);
        if (!norm) return;
        const isPerson = kind === 'person';
        const existing = contactEmailMap.get(norm);
        if (!existing || (!existing.isPerson && isPerson)) {
          contactEmailMap.set(norm, { partyId: canonicalId, isPerson });
        }
      };
      for (const p of partyRows.rows) registerContact(p.email, p.canonical_id, p.kind);
      for (const cp of cpRows.rows) registerContact(cp.value_norm, cp.canonical_id, cp.kind);

      const candidateCanonicalIds = [...new Set([...contactEmailMap.values()].map((v) => v.partyId))];
      if (candidateCanonicalIds.length > 0) {
        // Lock canonical contacts FOR SHARE in deterministic order so concurrent PDPL erasure serializes
        // cleanly with message ingestion (erased contacts are skipped; post-commit erasure triggers redact).
        const lockedCanonical = await sql<{ id: string }>`
          SELECT id
            FROM ludy_kernel.party
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ANY(${candidateCanonicalIds}::uuid[])
             AND erased_at IS NULL
             AND duplicate_of IS NULL
           ORDER BY id ASC
           FOR SHARE`.execute(ctx.trx);
        for (const r of lockedCanonical.rows) liveCanonicalIds.add(r.id);

        const matchedPartyIds = [...liveCanonicalIds];
        if (matchedPartyIds.length > 0) {
          const cluster = await resolveCanonicalPartyClusters(ctx, matchedPartyIds);
          const canonicalByMember = new Map(cluster.map((c) => [c.memberId, c.canonicalId]));
          const allClusterIds = cluster.length > 0 ? cluster.map((c) => c.memberId) : matchedPartyIds;
          const openDealRows = await sql<{ party_id: string; deal_id: string }>`
            SELECT DISTINCT ON (d.party_id) d.party_id, d.id AS deal_id
              FROM ludy_crm.deal d
              JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
             WHERE d.org_id = ${ctx.orgId}::uuid
               AND d.party_id = ANY(${allClusterIds}::uuid[])
               AND d.closed_at IS NULL
               AND s.kind = 'open'
             ORDER BY d.party_id, d.updated_at DESC, d.id DESC`.execute(ctx.trx);
          for (const r of openDealRows.rows) {
            const canonical = canonicalByMember.get(r.party_id) ?? r.party_id;
            if (!openDealByParty.has(canonical)) openDealByParty.set(canonical, r.deal_id);
          }
        }
      }
    }

    interface UnresolvedOutboundRow {
      id: string;
      thread_id: string;
      to_emails: string[];
      subject: string;
      body_text: string;
      visibility: RepMailboxVisibility;
      created_at: Date | string;
    }
    const unresolvedOutbound: UnresolvedOutboundRow[] = [];
    if (preparedMessages.some((p) => p.msg.direction === 'outbound')) {
      // Lock unresolved outbound rows FOR UPDATE BEFORE snapshotting existingProviderIds / privateThreadIds so a
      // concurrent reply_mark settling a private_to_rep reply finishes before we read thread visibility state.
      const pendingRows = await sql<UnresolvedOutboundRow>`
        SELECT id, thread_id, to_emails, subject, body_text, visibility, created_at
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_id = ${conn.member_id}::uuid
           AND connection_id = ${conn.id}::uuid
           AND direction = 'outbound'
           AND (
             delivery_status = 'sending'
             OR (delivery_status = 'send_failed' AND send_error LIKE 'Delivery status unknown%')
           )
           AND provider_message_id LIKE 'pending:%'
           AND (${conn.sandbox_mode}::boolean OR provider_message_id NOT LIKE 'pending:sandbox:%')
         ORDER BY created_at ASC, id ASC
         LIMIT 200
         FOR UPDATE`.execute(ctx.trx);
      unresolvedOutbound.push(...pendingRows.rows);
    }

    const batchProviderIds = [...new Set(preparedMessages.map((p) => p.msg.providerMessageId))];
    const existingProviderIds = new Set<string>();
    if (batchProviderIds.length > 0) {
      const existingRows = await sql<{ provider_message_id: string }>`
        SELECT provider_message_id
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_id = ${conn.member_id}::uuid
           AND provider_message_id = ANY(${batchProviderIds}::text[])`.execute(ctx.trx);
      for (const r of existingRows.rows) existingProviderIds.add(r.provider_message_id);
    }

    const batchThreadIds = [...new Set(preparedMessages.map((p) => p.msg.threadId))];
    const privateThreadIds = new Set<string>();
    if (batchThreadIds.length > 0) {
      const privRows = await sql<{ thread_id: string }>`
        SELECT DISTINCT thread_id
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_id = ${conn.member_id}::uuid
           AND thread_id = ANY(${batchThreadIds}::text[])
           AND visibility = 'private_to_rep'
           AND (connection_id = ${conn.id}::uuid OR connection_id IS NULL)`.execute(ctx.trx);
      for (const r of privRows.rows) privateThreadIds.add(r.thread_id);
    }

    const normalizeSubjectForReconcile = (value: string): string => {
      let s = value.trim().toLowerCase();
      while (/^(?:re|fw|fwd)\s*:\s*/.test(s)) {
        s = s.replace(/^(?:re|fw|fwd)\s*:\s*/, '').trim();
      }
      return s.replace(/\s+/g, ' ');
    };
    const normalizeBodyForReconcile = (value: string): string => value.replace(/\s+/g, ' ').trim();

    interface EligibleIngestMessage {
      msg: z.infer<typeof zIncomingMailboxMessage>;
      fromEmail: string;
      toEmails: string[];
      matchedContactId: string;
      dealId: string | null;
      subject: string;
      bodyText: string;
      snippet: string;
      sentAt: Date;
      reconciled: boolean;
    }

    const eligibleMessages: EligibleIngestMessage[] = [];
    const seenBatchProviderIds = new Set<string>();
    for (const { msg, fromEmail, toEmails, counterparties } of preparedMessages) {
      if (existingProviderIds.has(msg.providerMessageId) || seenBatchProviderIds.has(msg.providerMessageId)) {
        continue;
      }
      seenBatchProviderIds.add(msg.providerMessageId);

      // Contact-only ingestion: must match an existing non-erased canonical CRM Contact.
      let matchedContactId: string | null = null;
      for (const addr of counterparties) {
        const hit = contactEmailMap.get(addr);
        if (hit && liveCanonicalIds.has(hit.partyId)) {
          matchedContactId = hit.partyId;
          break;
        }
      }
      if (!matchedContactId) {
        dropped += 1;
        continue;
      }

      const dealId = openDealByParty.get(matchedContactId) ?? null;
      const subject = plainLine(sanitizePlainEmailText(msg.subject, 500), 500);
      const hasHtml = Boolean(msg.bodyHtml && msg.bodyHtml.trim() !== '');
      // Use HTML tokenizer ONLY for HTML bodies; preserve plain-text bodies (for example Outlook text bodies
      // containing <name@example.com> or <https://...>) via sanitizePlainEmailText.
      const bodyText = hasHtml
        ? sanitizeEmailHtmlToText(msg.bodyHtml, 20_000)
        : sanitizePlainEmailText(msg.bodyText ?? '', 20_000);
      const snippet = buildEmailSnippet(bodyText, subject);
      const sentAt = new Date(msg.sentAt);
      eligibleMessages.push({
        msg,
        fromEmail,
        toEmails,
        matchedContactId,
        dealId,
        subject,
        bodyText,
        snippet,
        sentAt,
        reconciled: false,
      });
    }

    let ingested = 0;
    let queuedExtract = 0;
    const extractCutoff = new Date(ctx.now.getTime() - EXTRACT_MAX_AGE_DAYS * 86_400_000);
    const outboundMessageIds: string[] = [];
    const outboundThreadIdSet = new Set<string>();
    const recordOutboundReply = (messageId: string, threadIds: readonly string[]) => {
      outboundMessageIds.push(messageId);
      for (const tid of threadIds) {
        if (tid) outboundThreadIdSet.add(tid);
      }
    };
    const latestInboundByThread = new Map<
      string,
      { messageId: string; threadId: string; contactId: string; dealId: string | null; sentAt: Date }
    >();

    // Pass 1: reconcile ALL unresolved outbound messages in the batch BEFORE ingesting any inbound messages
    // or other thread siblings. This binds provider thread_ids and populates privateThreadIds up front so a
    // reverse-ordered batch (e.g. Outlook newest-first with an inbound customer reply ahead of an unresolved
    // private_to_rep outbound message) preserves private_to_rep and never leaks to shared_with_crm or the LLM.
    if (unresolvedOutbound.length > 0) {
      for (const item of eligibleMessages) {
        if (item.msg.direction !== 'outbound' || unresolvedOutbound.length === 0) continue;
        if (existingProviderIds.has(item.msg.providerMessageId)) continue;
        const normSubj = normalizeSubjectForReconcile(item.subject);
        const normBody = normalizeBodyForReconcile(item.bodyText);
        const matchIdx = unresolvedOutbound.findIndex((cand) => {
          if (cand.to_emails.length === 0) return false;
          const createdMs = new Date(cand.created_at).getTime();
          if (Number.isFinite(createdMs) && item.sentAt.getTime() < createdMs - 5 * 60_000) return false;
          if (cand.thread_id && !cand.thread_id.startsWith('ludy-thread-') && cand.thread_id !== item.msg.threadId) {
            return false;
          }
          if (!cand.to_emails.every((e) => item.toEmails.includes(e.toLowerCase()))) return false;
          if (normalizeSubjectForReconcile(cand.subject) !== normSubj) return false;
          const candBody = normalizeBodyForReconcile(cand.body_text);
          return candBody === normBody || (candBody.length >= 12 && normBody.startsWith(candBody));
        });
        if (matchIdx === -1) continue;
        const [matchedPending] = unresolvedOutbound.splice(matchIdx, 1);
        if (!matchedPending) continue;
        const reconciledVisibility: RepMailboxVisibility =
          matchedPending.visibility === 'private_to_rep' || privateThreadIds.has(item.msg.threadId)
            ? 'private_to_rep'
            : matchedPending.visibility;
        const { rows: reconciledRows } = await sql<{ id: string; sent_at: Date | string }>`
          UPDATE ludy_crm.rep_mailbox_message
             SET provider_message_id = ${item.msg.providerMessageId},
                 thread_id = ${item.msg.threadId},
                 deal_id = COALESCE(deal_id, ${item.dealId}::uuid),
                 visibility = ${reconciledVisibility},
                 delivery_status = 'synced',
                 send_error = NULL,
                 updated_at = ${ctx.now}
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ${matchedPending.id}::uuid
             AND provider_message_id LIKE 'pending:%'
             AND NOT EXISTS (
               SELECT 1
                 FROM ludy_crm.rep_mailbox_message ex
                WHERE ex.org_id = ${ctx.orgId}::uuid
                  AND ex.member_id = ${conn.member_id}::uuid
                  AND ex.provider_message_id = ${item.msg.providerMessageId}
             )
           RETURNING id, sent_at`.execute(ctx.trx);
        if (reconciledRows[0]?.id) {
          existingProviderIds.add(item.msg.providerMessageId);
          if (reconciledVisibility === 'private_to_rep') privateThreadIds.add(item.msg.threadId);
          recordOutboundReply(reconciledRows[0].id, [item.msg.threadId, matchedPending.thread_id]);
          ingested += 1;
          item.reconciled = true;
        } else {
          // Belt-and-suspenders: if a concurrent reply_mark already settled this message, propagate
          // private_to_rep visibility to privateThreadIds before Pass 2 processes inbound replies.
          if (reconciledVisibility === 'private_to_rep') {
            privateThreadIds.add(item.msg.threadId);
          }
          const { rows: settledRows } = await sql<{ visibility: RepMailboxVisibility }>`
            SELECT visibility
              FROM ludy_crm.rep_mailbox_message
             WHERE org_id = ${ctx.orgId}::uuid
               AND member_id = ${conn.member_id}::uuid
               AND provider_message_id = ${item.msg.providerMessageId}`.execute(ctx.trx);
          if (settledRows[0]) {
            existingProviderIds.add(item.msg.providerMessageId);
            if (settledRows[0].visibility === 'private_to_rep') privateThreadIds.add(item.msg.threadId);
            item.reconciled = true;
          }
        }
      }
    }

    // Pass 2: insert remaining outbound messages, then inbound messages against the complete privateThreadIds set.
    const pass2Messages = [
      ...eligibleMessages.filter((item) => !item.reconciled && item.msg.direction === 'outbound'),
      ...eligibleMessages.filter((item) => !item.reconciled && item.msg.direction === 'inbound'),
    ];

    for (const item of pass2Messages) {
      if (existingProviderIds.has(item.msg.providerMessageId)) {
        continue;
      }

      const effectiveVisibility: RepMailboxVisibility = privateThreadIds.has(item.msg.threadId)
        ? 'private_to_rep'
        : (conn.default_visibility as RepMailboxVisibility);

      const { rows: insertedRows } = await sql<{ id: string }>`
        INSERT INTO ludy_crm.rep_mailbox_message (
          org_id, connection_id, member_id, provider_message_id, thread_id,
          contact_id, deal_id, direction, from_email, to_emails,
          subject, snippet, body_text, sent_at, visibility, delivery_status, created_at, updated_at
        )
        VALUES (
          ${ctx.orgId}::uuid,
          ${conn.id}::uuid,
          ${conn.member_id}::uuid,
          ${item.msg.providerMessageId},
          ${item.msg.threadId},
          ${item.matchedContactId}::uuid,
          ${item.dealId}::uuid,
          ${item.msg.direction},
          ${item.fromEmail},
          ${item.toEmails}::text[],
          ${item.subject},
          ${item.snippet},
          ${item.bodyText},
          ${item.sentAt},
          ${effectiveVisibility},
          'synced',
          ${ctx.now},
          ${ctx.now}
        )
        ON CONFLICT (org_id, member_id, provider_message_id) DO NOTHING
        RETURNING id`.execute(ctx.trx);

      const insertedId = insertedRows[0]?.id;
      if (insertedId) {
        existingProviderIds.add(item.msg.providerMessageId);
        if (effectiveVisibility === 'private_to_rep') privateThreadIds.add(item.msg.threadId);
        ingested += 1;
        if (item.msg.direction === 'outbound') {
          recordOutboundReply(insertedId, [item.msg.threadId]);
        } else if (
          item.msg.direction === 'inbound' &&
          effectiveVisibility === 'shared_with_crm' &&
          item.sentAt.getTime() >= extractCutoff.getTime()
        ) {
          // Private-to-rep and stale (> EXTRACT_MAX_AGE_DAYS) inbound emails are never queued for LLM extraction;
          // keep only the latest eligible inbound per (member_id, thread_id, contact_id, lower(from_email)) in this
          // batch so different sender addresses of a merged contact stay isolated for PDPL erasure (#13216, #13316).
          const threadContactKey = `${item.msg.threadId}\u0000${item.matchedContactId}\u0000${item.fromEmail.toLowerCase()}`;
          const prev = latestInboundByThread.get(threadContactKey);
          if (
            !prev ||
            item.sentAt.getTime() > prev.sentAt.getTime() ||
            (item.sentAt.getTime() === prev.sentAt.getTime() && insertedId > prev.messageId)
          ) {
            latestInboundByThread.set(threadContactKey, {
              messageId: insertedId,
              threadId: item.msg.threadId,
              contactId: item.matchedContactId,
              dealId: item.dealId,
              sentAt: item.sentAt,
            });
          }
        }
      } else if (item.msg.direction === 'outbound') {
        // If a concurrent reply_mark inserted/settled this outbound message right before our INSERT,
        // inspect its visibility so inbound replies in this batch still inherit private_to_rep.
        const { rows: conflictRows } = await sql<{ visibility: RepMailboxVisibility }>`
          SELECT visibility
            FROM ludy_crm.rep_mailbox_message
           WHERE org_id = ${ctx.orgId}::uuid
             AND member_id = ${conn.member_id}::uuid
             AND provider_message_id = ${item.msg.providerMessageId}`.execute(ctx.trx);
        if (conflictRows[0]?.visibility === 'private_to_rep') {
          privateThreadIds.add(item.msg.threadId);
        }
      }
    }

    // Auto-dismiss pending follow_up_task proposals on older inbound messages when a confirmed outbound reply
    // to the same contact lands in the same thread (or references the inbound provider message).
    // Updates ONLY status and updated_at so private outbound content never leaks.
    if (outboundMessageIds.length > 0) {
      const { rows: splitReplyThreads } = await sql<{ thread_id: string }>`
        SELECT DISTINCT in_m.thread_id
          FROM ludy_crm.rep_mailbox_message out_m
          JOIN ludy_crm.rep_mailbox_message in_m
            ON in_m.org_id = out_m.org_id
           AND in_m.member_id = out_m.member_id
           AND in_m.provider_message_id = out_m.reply_to_provider_message_id
         WHERE out_m.org_id = ${ctx.orgId}::uuid
           AND out_m.id = ANY(${outboundMessageIds}::uuid[])
           AND out_m.reply_to_provider_message_id IS NOT NULL`.execute(ctx.trx);
      for (const r of splitReplyThreads) {
        if (r.thread_id) outboundThreadIdSet.add(r.thread_id);
      }
      const sortedOutThreads = [...outboundThreadIdSet].sort();
      if (sortedOutThreads.length > 0) {
        await sql`
          SELECT pg_catalog.pg_advisory_xact_lock(
                   pg_catalog.hashtextextended(
                     'rep_mailbox_proposal:' || ${ctx.orgId} || ':' || ${conn.member_id} || ':' || u.tid || ':follow_up_task',
                     0
                   )
                 )
            FROM pg_catalog.unnest(${sortedOutThreads}::text[]) WITH ORDINALITY AS u(tid, ord)
           ORDER BY u.ord ASC`.execute(ctx.trx);
      }
      await sql`
        WITH to_dismiss AS (
          SELECT p.id
            FROM ludy_crm.rep_mailbox_proposal p
            JOIN ludy_crm.rep_mailbox_message m
              ON m.org_id = p.org_id
             AND m.id = p.message_id
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.member_id = ${conn.member_id}::uuid
             AND p.kind = 'follow_up_task'
             AND p.status = 'pending'
             AND m.member_id = ${conn.member_id}::uuid
             AND m.direction = 'inbound'
             AND (
               EXISTS (
                 SELECT 1
                   FROM ludy_crm.rep_mailbox_message out_m
                  WHERE out_m.org_id = ${ctx.orgId}::uuid
                    AND out_m.id = ANY(${outboundMessageIds}::uuid[])
                    AND out_m.member_id = ${conn.member_id}::uuid
                    AND out_m.direction = 'outbound'
                    AND out_m.delivery_status IN ('sent', 'synced')
                    AND out_m.thread_id = m.thread_id
                    AND out_m.sent_at >= m.sent_at
                    AND (out_m.contact_id = m.contact_id OR m.from_email = ANY(out_m.to_emails))
               )
               OR EXISTS (
                 SELECT 1
                   FROM ludy_crm.rep_mailbox_message out_m
                  WHERE out_m.org_id = ${ctx.orgId}::uuid
                    AND out_m.id = ANY(${outboundMessageIds}::uuid[])
                    AND out_m.member_id = ${conn.member_id}::uuid
                    AND out_m.direction = 'outbound'
                    AND out_m.delivery_status IN ('sent', 'synced')
                    AND out_m.reply_to_provider_message_id = m.provider_message_id
                    AND out_m.sent_at >= m.sent_at
                    AND (out_m.contact_id = m.contact_id OR m.from_email = ANY(out_m.to_emails))
               )
             )
           ORDER BY p.id ASC
           FOR UPDATE OF p
        )
        UPDATE ludy_crm.rep_mailbox_proposal p
           SET status = 'dismissed',
               updated_at = ${ctx.now}
          FROM to_dismiss d
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = d.id`.execute(ctx.trx);
    }

    // Emit extraction ONLY for the latest recent shared_with_crm inbound message per
    // (member_id, thread_id, contact_id, lower(from_email)) that has no newer inbound for that sender/contact
    // or confirmed outbound reply to the customer in DB or this batch (#13216, #13316).
    if (latestInboundByThread.size > 0) {
      const candidates = [...latestInboundByThread.values()];
      const candidateIds = candidates.map((c) => c.messageId);
      const { rows: eligibleExtractRows } = await sql<{ id: string }>`
        SELECT m.id
          FROM ludy_crm.rep_mailbox_message m
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND m.id = ANY(${candidateIds}::uuid[])
           AND m.direction = 'inbound'
           AND m.visibility = 'shared_with_crm'
           AND m.from_email <> ${ERASED_MAILBOX_MARKER}
           AND m.sent_at >= ${extractCutoff}
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_crm.rep_mailbox_message newer
              WHERE newer.org_id = m.org_id
                AND newer.member_id = m.member_id
                AND newer.thread_id = m.thread_id
                AND newer.sent_at >= m.sent_at
                AND newer.id <> m.id
                AND (
                  (
                    newer.direction = 'outbound'
                    AND newer.delivery_status IN ('sent', 'synced')
                    AND (newer.contact_id = m.contact_id OR m.from_email = ANY(newer.to_emails))
                  )
                  OR (
                    newer.direction = 'inbound'
                    AND newer.visibility = 'shared_with_crm'
                    AND newer.contact_id = m.contact_id
                    AND newer.from_email <> ${ERASED_MAILBOX_MARKER}
                    AND pg_catalog.lower(newer.from_email) = pg_catalog.lower(m.from_email)
                    AND (newer.sent_at > m.sent_at OR newer.id > m.id)
                  )
                )
           )
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_crm.rep_mailbox_message ref_m
               JOIN ludy_crm.rep_mailbox_message newer
                 ON newer.org_id = ref_m.org_id
                AND newer.member_id = ref_m.member_id
                AND newer.reply_to_provider_message_id = ref_m.provider_message_id
              WHERE ref_m.org_id = m.org_id
                AND ref_m.member_id = m.member_id
                AND ref_m.thread_id = m.thread_id
                AND ref_m.contact_id = m.contact_id
                AND ref_m.direction = 'inbound'
                AND newer.reply_to_provider_message_id IS NOT NULL
                AND newer.direction = 'outbound'
                AND newer.delivery_status IN ('sent', 'synced')
                AND newer.sent_at >= m.sent_at
                AND newer.sent_at >= ref_m.sent_at
                AND (newer.contact_id = m.contact_id OR m.from_email = ANY(newer.to_emails))
           )`.execute(ctx.trx);
      const eligibleIdSet = new Set(eligibleExtractRows.map((r) => r.id));
      for (const cand of candidates) {
        if (!eligibleIdSet.has(cand.messageId)) continue;
        await ctx.emit(REP_MAILBOX_MESSAGE_INGESTED_EVENT, {
          messageId: cand.messageId,
          connectionId: conn.id,
          contactId: cand.contactId,
          dealId: cand.dealId,
        });
        queuedExtract += 1;
      }
    }

    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_connection')
      .set({
        ...(input.nextSyncCursor !== undefined ? { sync_cursor: input.nextSyncCursor } : {}),
        last_synced_at: ctx.now,
        status_reason: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conn.id)
      .execute();

    ctx.audit({ connectionId: conn.id, ingested, dropped, truncatedDropped, queuedExtract });
    return { ingested, dropped, queuedExtract };
  },
});

export const repMailboxReplySend = defineCommand({
  name: 'crm.rep_mailbox.reply_send',
  input: zRepMailboxSendReplyInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxMessageView> => {
    const userId = requireHumanUser(ctx);
    const toEmail = normalizeEmailAddress(input.toEmail);
    if (!toEmail) {
      throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email người nhận không hợp lệ');
    }

    // Lock order: party -> rep_mailbox_connection -> rep_mailbox_message (matches reply_claim & PDPL erasure).
    const { rows: contactRows } = await sql<{ id: string; duplicate_of: string | null; erased_at: Date | string | null; name: string }>`
      SELECT id, duplicate_of, erased_at, name
        FROM ludy_kernel.party
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.contactId}::uuid
       FOR SHARE`.execute(ctx.trx);
    const rawContact = contactRows[0];
    if (!rawContact || rawContact.erased_at !== null || rawContact.name === ERASED_PARTY_NAME) {
      throw new DomainError('CONTACT_NOT_FOUND', 404, 'Không tìm thấy liên hệ CRM hợp lệ');
    }
    const canonicalContactId = rawContact.duplicate_of ?? rawContact.id;
    if (rawContact.duplicate_of) {
      const { rows: keeperRows } = await sql<{ id: string; erased_at: Date | string | null; name: string }>`
        SELECT id, erased_at, name
          FROM ludy_kernel.party
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ${canonicalContactId}::uuid
         FOR SHARE`.execute(ctx.trx);
      const keeper = keeperRows[0];
      if (!keeper || keeper.erased_at !== null || keeper.name === ERASED_PARTY_NAME) {
        throw new DomainError('CONTACT_NOT_FOUND', 404, 'Không tìm thấy liên hệ CRM hợp lệ');
      }
    }

    // Lock connection FOR SHARE after party FOR SHARE so sandbox-to-live upgrades serialize cleanly with reply_send.
    const { rows: connRows } = input.connectionId
      ? await sql<{
          id: string;
          member_id: string;
          mailbox_email: string;
          excluded_domains: unknown;
          default_visibility: string;
          status: string;
          sandbox_mode: boolean;
        }>`
          SELECT id, member_id, mailbox_email, excluded_domains, default_visibility, status, sandbox_mode
            FROM ludy_crm.rep_mailbox_connection
           WHERE org_id = ${ctx.orgId}::uuid
             AND member_id = ${userId}::uuid
             AND status = 'active'
             AND id = ${input.connectionId}::uuid
           FOR SHARE`.execute(ctx.trx)
      : await sql<{
          id: string;
          member_id: string;
          mailbox_email: string;
          excluded_domains: unknown;
          default_visibility: string;
          status: string;
          sandbox_mode: boolean;
        }>`
          SELECT id, member_id, mailbox_email, excluded_domains, default_visibility, status, sandbox_mode
            FROM ludy_crm.rep_mailbox_connection
           WHERE org_id = ${ctx.orgId}::uuid
             AND member_id = ${userId}::uuid
             AND status = 'active'
           ORDER BY connected_at DESC
           LIMIT 1
           FOR SHARE`.execute(ctx.trx);
    const conn = connRows[0];

    if (!conn) {
      throw new DomainError('MAILBOX_NOT_CONNECTED', 409, 'Bạn cần kết nối hộp thư Gmail hoặc Microsoft 365 đang hoạt động trước khi gửi phản hồi');
    }

    const excludedEntries = parseExcludedJson(conn.excluded_domains);
    const internalFence = await loadInternalFenceSets(ctx);
    if (isEmailExcludedByPrivacyFence(toEmail, internalFence.emails, internalFence.customDomains, excludedEntries)) {
      throw new DomainError('RECIPIENT_EXCLUDED', 422, 'Địa chỉ người nhận thuộc danh sách loại trừ hoặc tên miền nội bộ');
    }

    const contact = { id: canonicalContactId };
    const clusterIds = await resolveCanonicalPartyClusterIds(ctx, contact.id);
    const allowedContactIds = clusterIds.length > 0 ? clusterIds : [contact.id];

    // Verify that toEmail belongs to the target contact (canonical party or non-erased merged duplicate email /
    // contact_point) so a stale or mismatched client payload can never send email to an unrelated third party.
    const [partyEmailRows, contactPointRows] = await Promise.all([
      sql<{ email: string | null }>`
        SELECT email
          FROM ludy_kernel.party
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ANY(${allowedContactIds}::uuid[])
           AND erased_at IS NULL
           AND email IS NOT NULL`.execute(ctx.trx),
      sql<{ value_norm: string | null }>`
        SELECT cp.value_norm
          FROM ludy_kernel.contact_point cp
          JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
         WHERE cp.org_id = ${ctx.orgId}::uuid
           AND cp.party_id = ANY(${allowedContactIds}::uuid[])
           AND cp.kind = 'email'
           AND cp.erased_at IS NULL
           AND cp.value_norm IS NOT NULL
           AND p.erased_at IS NULL`.execute(ctx.trx),
    ]);
    const contactKnownEmails = new Set<string>();
    for (const r of partyEmailRows.rows) {
      const norm = normalizeEmailAddress(r.email);
      if (norm) contactKnownEmails.add(norm);
    }
    for (const r of contactPointRows.rows) {
      const norm = normalizeEmailAddress(r.value_norm);
      if (norm) contactKnownEmails.add(norm);
    }
    if (!contactKnownEmails.has(toEmail)) {
      throw new DomainError(
        'RECIPIENT_CONTACT_MISMATCH',
        422,
        'Địa chỉ email người nhận không thuộc liên hệ CRM đang chọn',
      );
    }

    let dealId: string | null = input.dealId ?? null;
    if (dealId !== null) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', dealId)
        .executeTakeFirst();
      if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội bán hàng');
      if (!allowedContactIds.includes(deal.party_id)) {
        throw new DomainError('DEAL_CONTACT_MISMATCH', 422, 'Cơ hội bán hàng không thuộc liên hệ đang chọn');
      }
    }

    let threadId = `ludy-thread-${ctx.now.getTime()}`;
    let replyToProviderMessageId: string | null = null;
    let inheritedPrivateVisibility = false;
    if (input.replyToMessageId) {
      const { rows: prevRows } = await sql<{
        thread_id: string;
        deal_id: string | null;
        connection_id: string | null;
        provider_message_id: string;
        visibility: RepMailboxVisibility;
      }>`
        SELECT thread_id, deal_id, connection_id, provider_message_id, visibility
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ${input.replyToMessageId}::uuid
           AND contact_id = ANY(${allowedContactIds}::uuid[])`.execute(ctx.trx);
      const prev = prevRows[0];
      if (!prev) {
        throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy email gốc để phản hồi');
      }
      if (prev.visibility === 'private_to_rep') inheritedPrivateVisibility = true;
      const isSyntheticSandboxParent =
        !conn.sandbox_mode &&
        (prev.provider_message_id.startsWith('sandbox-') ||
          prev.provider_message_id.startsWith('pending:sandbox:') ||
          prev.thread_id.startsWith('sandbox-thread-'));
      if (prev.connection_id === conn.id && !isSyntheticSandboxParent) {
        threadId = prev.thread_id;
        if (!prev.provider_message_id.startsWith('pending:')) {
          replyToProviderMessageId = prev.provider_message_id;
        }
      }
      if (dealId === null && prev.deal_id !== null) dealId = prev.deal_id;
    }

    const subject = plainLine(sanitizePlainEmailText(input.subject, 300), 300);
    const bodyText = sanitizePlainEmailText(input.bodyText, 12_000);
    if (!subject || !bodyText) {
      throw new DomainError('EMPTY_REPLY', 422, 'Tiêu đề và nội dung email phản hồi không được để trống');
    }
    const snippet = buildEmailSnippet(bodyText, subject);
    const visibility: RepMailboxVisibility =
      input.visibility ?? (inheritedPrivateVisibility ? 'private_to_rep' : (conn.default_visibility as RepMailboxVisibility));

    const pendingProviderPrefix = conn.sandbox_mode ? 'pending:sandbox:' : 'pending:';

    const { rows } = await sql<MessageRow>`
      INSERT INTO ludy_crm.rep_mailbox_message (
        org_id, connection_id, member_id, provider_message_id, reply_to_provider_message_id, thread_id,
        contact_id, deal_id, direction, from_email, to_emails,
        subject, snippet, body_text, sent_at, visibility, delivery_status, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${conn.id}::uuid,
        ${userId}::uuid,
        ${pendingProviderPrefix}::text || ludy_kernel.uuid_v7()::text,
        ${replyToProviderMessageId},
        ${threadId},
        ${contact.id}::uuid,
        ${dealId}::uuid,
        'outbound',
        ${conn.mailbox_email},
        ${[toEmail]}::text[],
        ${subject},
        ${snippet},
        ${bodyText},
        ${ctx.now},
        ${visibility},
        'pending_send',
        ${ctx.now},
        ${ctx.now}
      )
      RETURNING id, connection_id, member_id, provider_message_id, thread_id,
                contact_id, deal_id, direction, from_email, to_emails,
                subject, snippet, body_text, sent_at, visibility, delivery_status,
                send_error, created_at`.execute(ctx.trx);

    const inserted = rows[0];
    if (!inserted) throw new DomainError('INTERNAL', 500, 'Không thể tạo hàng đợi gửi email');

    await ctx.emit(REP_MAILBOX_REPLY_REQUESTED_EVENT, {
      connectionId: conn.id,
      messageId: inserted.id,
    });
    ctx.audit({
      connectionId: conn.id,
      messageId: inserted.id,
      contactId: contact.id,
      dealId,
      visibility,
    });
    return toMessageView(inserted, userId);
  },
});

export const repMailboxReplyClaim = defineCommand({
  name: 'crm.rep_mailbox.reply_claim',
  input: z.strictObject({
    messageId: zId,
    expectedSandboxMode: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    // Lock order: party -> rep_mailbox_connection -> rep_mailbox_message (matches PDPL erasure & disconnect to prevent deadlocks).
    const initial = await ctx.trx
      .selectFrom('ludy_crm.rep_mailbox_message')
      .select(['id', 'contact_id', 'connection_id', 'provider_message_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('delivery_status', '=', 'pending_send')
      .executeTakeFirst();
    if (!initial) {
      ctx.audit({ messageId: input.messageId, claimed: false });
      return { claimed: false, message: null };
    }

    const { rows: partyRows } = await sql<{ id: string; duplicate_of: string | null; erased_at: Date | string | null }>`
      SELECT id, duplicate_of, erased_at
        FROM ludy_kernel.party
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${initial.contact_id}::uuid
       FOR SHARE`.execute(ctx.trx);
    const party = partyRows[0];
    let isErased = !party || party.erased_at !== null;
    if (!isErased && party?.duplicate_of) {
      const { rows: keeperRows } = await sql<{ erased_at: Date | string | null }>`
        SELECT erased_at
          FROM ludy_kernel.party
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ${party.duplicate_of}::uuid
         FOR SHARE`.execute(ctx.trx);
      if (!keeperRows[0] || keeperRows[0].erased_at !== null) isErased = true;
    }

    if (isErased) {
      // Abort delivery if the contact was erased after the reply was queued.
      await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_message')
        .set({
          delivery_status: 'send_failed',
          send_error: 'Contact was erased before reply could be sent',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.messageId)
        .where('delivery_status', '=', 'pending_send')
        .execute();
      ctx.audit({ messageId: input.messageId, claimed: false, abortedErased: true });
      return { claimed: false, message: null };
    }

    if (!initial.connection_id) {
      ctx.audit({ messageId: input.messageId, claimed: false, connectionInactive: true });
      return { claimed: false, message: null };
    }
    const { rows: connRows } = await sql<{ status: RepMailboxStatus; sandbox_mode: boolean }>`
      SELECT status, sandbox_mode
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${initial.connection_id}::uuid
       FOR SHARE`.execute(ctx.trx);
    const connRow = connRows[0];
    if (!connRow || connRow.status !== 'active') {
      ctx.audit({ messageId: input.messageId, claimed: false, connectionInactive: true });
      return { claimed: false, message: null };
    }
    if (input.expectedSandboxMode !== undefined && connRow.sandbox_mode !== input.expectedSandboxMode) {
      ctx.audit({ messageId: input.messageId, claimed: false, sandboxModeMismatch: true });
      return { claimed: false, message: null };
    }
    if (!connRow.sandbox_mode && initial.provider_message_id.startsWith('pending:sandbox:')) {
      await ctx.trx
        .updateTable('ludy_crm.rep_mailbox_message')
        .set({
          delivery_status: 'send_failed',
          send_error: 'sandbox_transition_cancelled: Sandbox-queued reply cannot be sent through a live mailbox',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.messageId)
        .where('delivery_status', '=', 'pending_send')
        .execute();
      ctx.audit({ messageId: input.messageId, claimed: false, abortedSandboxOnLive: true });
      return { claimed: false, message: null };
    }

    const { rows } = await sql<{
      id: string;
      provider_message_id: string;
      from_email: string;
      to_emails: string[];
      subject: string;
      body_text: string;
      thread_id: string;
      reply_to_provider_message_id: string | null;
      created_at: Date | string;
    }>`
      UPDATE ludy_crm.rep_mailbox_message
         SET delivery_status = 'sending',
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.messageId}::uuid
         AND delivery_status = 'pending_send'
      RETURNING id, provider_message_id, from_email, to_emails, subject, body_text, thread_id, reply_to_provider_message_id, created_at`.execute(ctx.trx);
    const row = rows[0];
    if (!row) {
      ctx.audit({ messageId: input.messageId, claimed: false });
      return { claimed: false, message: null };
    }
    ctx.audit({ messageId: input.messageId, claimed: true });
    return {
      claimed: true,
      message: {
        providerMessageId: row.provider_message_id,
        fromEmail: row.from_email,
        toEmails: row.to_emails,
        subject: row.subject,
        bodyText: row.body_text,
        threadId: row.thread_id,
        replyToProviderMessageId: row.reply_to_provider_message_id,
        createdAt: isoOf(row.created_at),
      },
    };
  },
});

export const repMailboxReplyMark = defineCommand({
  name: 'crm.rep_mailbox.reply_mark',
  input: z.strictObject({
    messageId: zId,
    deliveryStatus: z.enum(['sent', 'send_failed']),
    expectedDeliveryStatus: z.enum(['sending', 'pending_send']).optional(),
    providerMessageId: z.string().min(1).max(256).optional(),
    threadId: z.string().min(1).max(256).optional(),
    sendError: z.string().max(500).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const { rows: targetRows } = await sql<{
      id: string;
      member_id: string;
      direction: RepMailboxDirection;
      thread_id: string;
      reply_to_provider_message_id: string | null;
      sent_at: Date | string;
      delivery_status: RepMailboxDeliveryStatus;
    }>`
      SELECT id, member_id, direction, thread_id, reply_to_provider_message_id, sent_at, delivery_status
        FROM ludy_crm.rep_mailbox_message
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.messageId}::uuid
       FOR UPDATE`.execute(ctx.trx);
    const target = targetRows[0];
    if (
      !target ||
      (target.delivery_status !== 'sending' && target.delivery_status !== 'pending_send') ||
      (input.expectedDeliveryStatus !== undefined && target.delivery_status !== input.expectedDeliveryStatus)
    ) {
      ctx.audit({ messageId: input.messageId, deliveryStatus: input.deliveryStatus, alreadySettled: true });
      return { messageId: input.messageId, deliveryStatus: input.deliveryStatus, updated: false };
    }

    // Reconcile if a concurrent sweep already ingested this just-sent message under providerMessageId:
    // remove the duplicate ingested row in the same transaction so the reply row takes ownership cleanly.
    if (input.deliveryStatus === 'sent' && input.providerMessageId) {
      await ctx.trx
        .deleteFrom('ludy_crm.rep_mailbox_message')
        .where('org_id', '=', ctx.orgId)
        .where('member_id', '=', target.member_id)
        .where('provider_message_id', '=', input.providerMessageId)
        .where('id', '!=', target.id)
        .execute();
    }

    const patch: Record<string, unknown> = {
      delivery_status: input.deliveryStatus,
      send_error: input.deliveryStatus === 'sent' ? null : (input.sendError ?? 'Send failed'),
      updated_at: ctx.now,
    };
    if (input.providerMessageId) patch.provider_message_id = input.providerMessageId;
    if (input.threadId) patch.thread_id = input.threadId;

    await ctx.trx
      .updateTable('ludy_crm.rep_mailbox_message')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', target.id)
      .execute();

    // Auto-dismiss pending follow_up_task proposals on older inbound messages in the same thread once an
    // outbound CRM reply is confirmed sent. Updates ONLY status and updated_at to preserve private_to_rep isolation.
    if (input.deliveryStatus === 'sent' && target.direction === 'outbound') {
      const targetThreadSet = new Set<string>([target.thread_id]);
      if (input.threadId) targetThreadSet.add(input.threadId);
      if (target.reply_to_provider_message_id) {
        const { rows: parentRows } = await sql<{ thread_id: string }>`
          SELECT thread_id
            FROM ludy_crm.rep_mailbox_message
           WHERE org_id = ${ctx.orgId}::uuid
             AND member_id = ${target.member_id}::uuid
             AND provider_message_id = ${target.reply_to_provider_message_id}
           LIMIT 1`.execute(ctx.trx);
        if (parentRows[0]?.thread_id) targetThreadSet.add(parentRows[0].thread_id);
      }
      const targetThreads = [...targetThreadSet].sort();
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
                 pg_catalog.hashtextextended(
                   'rep_mailbox_proposal:' || ${ctx.orgId} || ':' || ${target.member_id} || ':' || u.tid || ':follow_up_task',
                   0
                 )
               )
          FROM pg_catalog.unnest(${targetThreads}::text[]) WITH ORDINALITY AS u(tid, ord)
         ORDER BY u.ord ASC`.execute(ctx.trx);
      await sql`
        WITH to_dismiss AS (
          SELECT p.id
            FROM ludy_crm.rep_mailbox_proposal p
            JOIN ludy_crm.rep_mailbox_message m
              ON m.org_id = p.org_id
             AND m.id = p.message_id
            JOIN ludy_crm.rep_mailbox_message out_m
              ON out_m.org_id = p.org_id
             AND out_m.id = ${target.id}::uuid
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.member_id = ${target.member_id}::uuid
             AND p.kind = 'follow_up_task'
             AND p.status = 'pending'
             AND m.member_id = ${target.member_id}::uuid
             AND m.direction = 'inbound'
             AND (
               m.thread_id = ANY(${targetThreads}::text[])
               OR (
                 out_m.reply_to_provider_message_id IS NOT NULL
                 AND m.provider_message_id = out_m.reply_to_provider_message_id
               )
             )
             AND m.sent_at <= out_m.sent_at
             AND (out_m.contact_id = m.contact_id OR m.from_email = ANY(out_m.to_emails))
           ORDER BY p.id ASC
           FOR UPDATE OF p
        )
        UPDATE ludy_crm.rep_mailbox_proposal p
           SET status = 'dismissed',
               updated_at = ${ctx.now}
          FROM to_dismiss d
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = d.id`.execute(ctx.trx);
    }

    ctx.audit({ messageId: input.messageId, deliveryStatus: input.deliveryStatus, updated: true });
    return { messageId: input.messageId, deliveryStatus: input.deliveryStatus, updated: true };
  },
});

export const repMailboxSetVisibility = defineCommand({
  name: 'crm.rep_mailbox.visibility_set',
  input: zRepMailboxSetVisibilityInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxMessageView> => {
    const userId = requireHumanUser(ctx);
    const { rows } = await sql<MessageRow>`
      UPDATE ludy_crm.rep_mailbox_message
         SET visibility = ${input.visibility},
             updated_at = ${ctx.now}
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.messageId}::uuid
         AND member_id = ${userId}::uuid
      RETURNING id, connection_id, member_id, provider_message_id, thread_id,
                contact_id, deal_id, direction, from_email, to_emails,
                subject, snippet, body_text, sent_at, visibility, delivery_status,
                send_error, created_at`.execute(ctx.trx);

    const updated = rows[0];
    if (!updated) {
      throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Chỉ chủ hộp thư mới đổi được quyền riêng tư của email này');
    }

    if (input.visibility === 'private_to_rep') {
      // Privatize proposals attached to this message AND any later proposals in the same
      // (member_id, thread_id, contact_id) whose burst extraction could have included this message (#13216).
      await sql`
        WITH to_privatize AS (
          SELECT p.id
            FROM ludy_crm.rep_mailbox_proposal p
            JOIN ludy_crm.rep_mailbox_message m
              ON m.org_id = p.org_id
             AND m.id = p.message_id
            JOIN ludy_crm.rep_mailbox_message cur_m
              ON cur_m.org_id = p.org_id
             AND cur_m.id = ${updated.id}::uuid
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.member_id = ${userId}::uuid
             AND p.visibility <> 'private_to_rep'
             AND (
               p.message_id = cur_m.id
               OR (
                 cur_m.direction = 'inbound'
                 AND m.member_id = cur_m.member_id
                 AND m.thread_id = cur_m.thread_id
                 AND m.contact_id = cur_m.contact_id
                 AND m.direction = 'inbound'
                 AND (m.sent_at > cur_m.sent_at OR (m.sent_at = cur_m.sent_at AND m.id >= cur_m.id))
               )
             )
           ORDER BY p.id ASC
           FOR UPDATE OF p
        )
        UPDATE ludy_crm.rep_mailbox_proposal p
           SET visibility = 'private_to_rep',
               updated_at = ${ctx.now}
          FROM to_privatize tp
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = tp.id`.execute(ctx.trx);
    } else {
      // Re-share proposals on this message ONLY when no earlier inbound message in the same
      // (member_id, thread_id, contact_id) remains private_to_rep (prevents exposing burst-derived private text).
      // Lock in deterministic p.id ASC order to match to_privatize and proposal_stage (#13316).
      await sql`
        WITH to_share AS (
          SELECT p.id
            FROM ludy_crm.rep_mailbox_proposal p
            JOIN ludy_crm.rep_mailbox_message cur_m
              ON cur_m.org_id = p.org_id
             AND cur_m.id = ${updated.id}::uuid
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.message_id = cur_m.id
             AND p.visibility <> 'shared_with_crm'
             AND NOT EXISTS (
               SELECT 1
                 FROM ludy_crm.rep_mailbox_message earlier
                WHERE earlier.org_id = cur_m.org_id
                  AND earlier.member_id = cur_m.member_id
                  AND earlier.thread_id = cur_m.thread_id
                  AND earlier.contact_id = cur_m.contact_id
                  AND earlier.direction = 'inbound'
                  AND earlier.visibility = 'private_to_rep'
                  AND earlier.id <> cur_m.id
                  AND (earlier.sent_at < cur_m.sent_at OR (earlier.sent_at = cur_m.sent_at AND earlier.id < cur_m.id))
             )
           ORDER BY p.id ASC
           FOR UPDATE OF p
        )
        UPDATE ludy_crm.rep_mailbox_proposal p
           SET visibility = 'shared_with_crm',
               updated_at = ${ctx.now}
          FROM to_share ts
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = ts.id`.execute(ctx.trx);
    }

    ctx.audit({ messageId: updated.id, visibility: input.visibility });
    return toMessageView(updated, userId);
  },
});

export const repMailboxProposalStage = defineCommand({
  name: 'crm.rep_mailbox.proposal_stage',
  input: z.strictObject({
    messageId: zId,
    sourceMessageIds: z.array(zId).max(10).optional(),
    kind: z.enum(REP_MAILBOX_PROPOSAL_KINDS),
    summary: z.string().trim().min(1).max(600),
    proposedTaskTitle: z.string().trim().max(240).nullable(),
    proposedDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    proposedStageId: zId.nullable(),
    confidence: z.enum(REP_MAILBOX_PROPOSAL_CONFIDENCES),
    actorOrigin: z.enum(['ai', 'system']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    // Lock order: party -> rep_mailbox_message (matches z_rep_mailbox_party_erased trigger to avoid deadlocks).
    // Step 1: read contact_id unlocked.
    const initialMsg = await ctx.trx
      .selectFrom('ludy_crm.rep_mailbox_message')
      .select(['id', 'contact_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!initialMsg) {
      throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Email đồng bộ không còn tồn tại');
    }

    // Step 2: lock contact party (and canonical keeper if merged) FOR SHARE first.
    const { rows: partyRows } = await sql<{ id: string; duplicate_of: string | null; erased_at: Date | string | null }>`
      SELECT id, duplicate_of, erased_at
        FROM ludy_kernel.party
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${initialMsg.contact_id}::uuid
       FOR SHARE`.execute(ctx.trx);
    const party = partyRows[0];
    if (!party || party.erased_at !== null) {
      ctx.audit({ messageId: initialMsg.id, proposalId: null, skippedErased: true });
      return { proposalId: null };
    }
    if (party.duplicate_of) {
      const { rows: keeperRows } = await sql<{ erased_at: Date | string | null }>`
        SELECT erased_at
          FROM ludy_kernel.party
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ${party.duplicate_of}::uuid
         FOR SHARE`.execute(ctx.trx);
      if (!keeperRows[0] || keeperRows[0].erased_at !== null) {
        ctx.audit({ messageId: initialMsg.id, proposalId: null, skippedErased: true });
        return { proposalId: null };
      }
    }

    // Step 3: lock and re-read rep_mailbox_message (and any burst sourceMessageIds) FOR SHARE in deterministic
    // id order so visibility and PDPL erasure state stay synchronized with concurrent updates (#13216, #13316).
    const allLockedMessageIds = [...new Set([input.messageId, ...(input.sourceMessageIds ?? [])])].sort();
    const { rows: msgRows } = await sql<{
      id: string;
      contact_id: string;
      deal_id: string | null;
      member_id: string;
      thread_id: string;
      provider_message_id: string;
      from_email: string;
      direction: RepMailboxDirection;
      sent_at: Date | string;
      sent_at_us: string;
      visibility: RepMailboxVisibility;
    }>`
      SELECT id, contact_id, deal_id, member_id, thread_id, provider_message_id, from_email, direction, sent_at,
             pg_catalog.to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sent_at_us,
             visibility
        FROM ludy_crm.rep_mailbox_message
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ANY(${allLockedMessageIds}::uuid[])
       ORDER BY id ASC
       FOR SHARE`.execute(ctx.trx);
    const msg = msgRows.find((r) => r.id === input.messageId);
    if (!msg) {
      throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Email đồng bộ không còn tồn tại');
    }

    const msgFromEmailLower = msg.from_email.trim().toLowerCase();
    if (msgFromEmailLower === ERASED_MAILBOX_MARKER) {
      ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedErased: true });
      return { proposalId: null };
    }

    // Validate every burst sourceMessageId against msg (#13216, #13316):
    // - PDPL erasure completeness: rep_mailbox_private_erase performs full redaction on party_matched OR
    //   (from_email_matched AND direction = 'inbound'). Requiring identical (org_id, member_id, thread_id,
    //   contact_id, direction = 'inbound', lower(from_email)), non-erased status, and strict chronological
    //   precedence guarantees that erasing either the contact or the sender email redacts both source messages
    //   and the synthesized proposal without leaving un-redacted text behind.
    // - Visibility sync: if a validated same-sender source became private_to_rep during the LLM call, keep the
    //   derived proposal private_to_rep so private email text can never leak to other CRM editors.
    const extraSourceIds = [...new Set((input.sourceMessageIds ?? []).filter((id) => id !== msg.id))];
    let effectiveProposalVisibility: RepMailboxVisibility = msg.visibility;
    if (extraSourceIds.length > 0) {
      if (msg.direction !== 'inbound') {
        ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedSourceSenderMismatch: true });
        return { proposalId: null };
      }
      const byId = new Map(msgRows.map((r) => [r.id, r]));
      for (const sid of extraSourceIds) {
        const src = byId.get(sid);
        if (!src) {
          ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedSourceMissing: true });
          return { proposalId: null };
        }
        const srcFromEmailLower = src.from_email.trim().toLowerCase();
        if (srcFromEmailLower === ERASED_MAILBOX_MARKER) {
          ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedErased: true });
          return { proposalId: null };
        }
        const isStrictlyPrior =
          src.sent_at_us < msg.sent_at_us || (src.sent_at_us === msg.sent_at_us && src.id < msg.id);
        if (
          src.direction !== 'inbound' ||
          src.member_id !== msg.member_id ||
          src.thread_id !== msg.thread_id ||
          src.contact_id !== msg.contact_id ||
          srcFromEmailLower !== msgFromEmailLower ||
          !isStrictlyPrior
        ) {
          ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedSourceSenderMismatch: true });
          return { proposalId: null };
        }
        if (src.visibility !== 'shared_with_crm') {
          effectiveProposalVisibility = 'private_to_rep';
        }
      }
    }

    // Serialize concurrent proposal staging and reply auto-dismissal on the same (org_id, member_id, thread_id, kind)
    // so at most one pending proposal of a given kind exists per sender stream even under burst/reply races (#13216, #13316).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`rep_mailbox_proposal:${ctx.orgId}:${msg.member_id}:${msg.thread_id}:${input.kind}`}, 0))`.execute(ctx.trx);

    // Thread-level superseding applies per (member_id, thread_id, contact_id, lower(from_email)) to follow_up_task
    // and deal_stage_change so isolated sender streams of a merged contact never drop each other's open cards (#13316).
    const supersedesOlderInThread = input.kind === 'follow_up_task' || input.kind === 'deal_stage_change';

    // Re-check mid-flight proposal decisions and pending commitments across burst source messages (#13316).
    // Bounds the locked row set to the burst window [min_src, cur_m) plus any pending same-kind proposals eligible
    // for superseding below, locked in deterministic dp.id ASC order so in-flight approve/dismiss commits first
    // without scanning full thread history or introducing lock-order deadlocks.
    if (extraSourceIds.length > 0) {
      const { rows: sourceDecisionRows } = await sql<{ id: string; blocks_source: boolean }>`
        WITH cur_m AS (
          SELECT org_id, id, member_id, thread_id, contact_id, from_email, sent_at
            FROM ludy_crm.rep_mailbox_message
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ${msg.id}::uuid
        ),
        min_src AS (
          SELECT id, sent_at
            FROM ludy_crm.rep_mailbox_message
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ANY(${extraSourceIds}::uuid[])
           ORDER BY sent_at ASC, id ASC
           LIMIT 1
        )
        SELECT dp.id,
               (
                 handled_m.direction = 'inbound'
                 AND (dp.decided_at IS NOT NULL OR (dp.kind = 'commitment' AND dp.status = 'pending'))
                 AND (
                   handled_m.id = ANY(${extraSourceIds}::uuid[])
                   OR (
                     (handled_m.sent_at > min_src.sent_at OR (handled_m.sent_at = min_src.sent_at AND handled_m.id >= min_src.id))
                     AND (handled_m.sent_at < cur_m.sent_at OR (handled_m.sent_at = cur_m.sent_at AND handled_m.id < cur_m.id))
                   )
                 )
               ) AS blocks_source
          FROM ludy_crm.rep_mailbox_proposal dp
          JOIN ludy_crm.rep_mailbox_message handled_m
            ON handled_m.org_id = dp.org_id
           AND handled_m.id = dp.message_id
          CROSS JOIN cur_m
          CROSS JOIN min_src
         WHERE dp.org_id = cur_m.org_id
           AND dp.member_id = cur_m.member_id
           AND handled_m.member_id = cur_m.member_id
           AND handled_m.thread_id = cur_m.thread_id
           AND handled_m.contact_id = cur_m.contact_id
           AND pg_catalog.lower(handled_m.from_email) = pg_catalog.lower(cur_m.from_email)
           AND handled_m.sent_at <= cur_m.sent_at
           AND handled_m.id <> cur_m.id
           AND (handled_m.sent_at < cur_m.sent_at OR handled_m.id < cur_m.id)
           AND (
             (
               handled_m.direction = 'inbound'
               AND (
                 handled_m.sent_at > min_src.sent_at
                 OR (handled_m.sent_at = min_src.sent_at AND handled_m.id >= min_src.id)
               )
             )
             OR (${supersedesOlderInThread} AND dp.kind = ${input.kind} AND dp.status = 'pending')
           )
         ORDER BY dp.id ASC
         FOR UPDATE OF dp`.execute(ctx.trx);
      if (sourceDecisionRows.some((r) => r.blocks_source)) {
        ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, skippedDecidedSource: true });
        return { proposalId: null, skippedDecidedSource: true };
      }
    }

    // If a confirmed outbound reply to this customer already answered this inbound message (same thread or a
    // provider-split reply referencing any inbound message in the same thread for this contact), never stage a
    // stale follow_up_task card even if the reply landed mid-LLM call (#13216, #13316).
    if (input.kind === 'follow_up_task' && msg.direction === 'inbound') {
      const { rows: answeredRows } = await sql<{ answered: boolean }>`
        SELECT (
          EXISTS (
            SELECT 1
              FROM ludy_crm.rep_mailbox_message out_m
              JOIN ludy_crm.rep_mailbox_message cur_m
                ON cur_m.org_id = out_m.org_id
               AND cur_m.id = ${msg.id}::uuid
             WHERE out_m.org_id = ${ctx.orgId}::uuid
               AND out_m.member_id = ${msg.member_id}::uuid
               AND out_m.thread_id = cur_m.thread_id
               AND out_m.direction = 'outbound'
               AND out_m.delivery_status IN ('sent', 'synced')
               AND out_m.sent_at >= cur_m.sent_at
               AND (out_m.contact_id = cur_m.contact_id OR cur_m.from_email = ANY(out_m.to_emails))
          )
          OR EXISTS (
            SELECT 1
              FROM ludy_crm.rep_mailbox_message cur_m
              JOIN ludy_crm.rep_mailbox_message ref_m
                ON ref_m.org_id = cur_m.org_id
               AND ref_m.member_id = cur_m.member_id
               AND ref_m.thread_id = cur_m.thread_id
               AND ref_m.contact_id = cur_m.contact_id
               AND ref_m.direction = 'inbound'
              JOIN ludy_crm.rep_mailbox_message out_m
                ON out_m.org_id = ref_m.org_id
               AND out_m.member_id = ref_m.member_id
               AND out_m.reply_to_provider_message_id = ref_m.provider_message_id
             WHERE cur_m.org_id = ${ctx.orgId}::uuid
               AND cur_m.id = ${msg.id}::uuid
               AND out_m.reply_to_provider_message_id IS NOT NULL
               AND out_m.direction = 'outbound'
               AND out_m.delivery_status IN ('sent', 'synced')
               AND out_m.sent_at >= cur_m.sent_at
               AND out_m.sent_at >= ref_m.sent_at
               AND (out_m.contact_id = cur_m.contact_id OR cur_m.from_email = ANY(out_m.to_emails))
          )
        ) AS answered`.execute(ctx.trx);
      if (answeredRows[0]?.answered === true) {
        ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, answeredByOutbound: true });
        return { proposalId: null };
      }
    }

    if (supersedesOlderInThread) {
      // If a strictly newer message for the same contact and sender address in the same thread already holds a
      // pending proposal of the same kind, skip staging this older message so an out-of-order worker cannot create
      // a duplicate card without dropping another sender address's independent card (#13216, #13316).
      const { rows: newerPendingRows } = await sql<{ id: string }>`
        SELECT p.id
          FROM ludy_crm.rep_mailbox_proposal p
          JOIN ludy_crm.rep_mailbox_message m
            ON m.org_id = p.org_id
           AND m.id = p.message_id
          JOIN ludy_crm.rep_mailbox_message cur_m
            ON cur_m.org_id = p.org_id
           AND cur_m.id = ${msg.id}::uuid
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.member_id = ${msg.member_id}::uuid
           AND p.kind = ${input.kind}
           AND p.status = 'pending'
           AND m.member_id = ${msg.member_id}::uuid
           AND m.thread_id = cur_m.thread_id
           AND m.contact_id = cur_m.contact_id
           AND pg_catalog.lower(m.from_email) = pg_catalog.lower(cur_m.from_email)
           AND m.sent_at >= cur_m.sent_at
           AND m.id <> cur_m.id
           AND (m.sent_at > cur_m.sent_at OR m.id > cur_m.id)
         LIMIT 1`.execute(ctx.trx);
      if (newerPendingRows[0]) {
        ctx.audit({ messageId: msg.id, proposalId: null, kind: input.kind, supersededByNewer: true });
        return { proposalId: null };
      }
    }

    let validStageId: string | null = null;
    if (input.kind === 'deal_stage_change' && input.proposedStageId && msg.deal_id) {
      const stage = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.proposedStageId)
        .executeTakeFirst();
      validStageId = stage ? stage.id : null;
    }

    // Supersede any older pending follow_up_task / deal_stage_change proposals on earlier messages for the same
    // (member_id, thread_id, contact_id, lower(from_email)) (#13216, #13316).
    if (supersedesOlderInThread) {
      await sql`
        WITH superseded AS (
          SELECT p.id
            FROM ludy_crm.rep_mailbox_proposal p
            JOIN ludy_crm.rep_mailbox_message m
              ON m.org_id = p.org_id
             AND m.id = p.message_id
            JOIN ludy_crm.rep_mailbox_message cur_m
              ON cur_m.org_id = p.org_id
             AND cur_m.id = ${msg.id}::uuid
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.member_id = ${msg.member_id}::uuid
             AND p.kind = ${input.kind}
             AND p.status = 'pending'
             AND m.member_id = ${msg.member_id}::uuid
             AND m.thread_id = cur_m.thread_id
             AND m.contact_id = cur_m.contact_id
             AND pg_catalog.lower(m.from_email) = pg_catalog.lower(cur_m.from_email)
             AND m.sent_at <= cur_m.sent_at
             AND m.id <> cur_m.id
             AND (m.sent_at < cur_m.sent_at OR m.id < cur_m.id)
           ORDER BY p.id ASC
           FOR UPDATE OF p
        )
        UPDATE ludy_crm.rep_mailbox_proposal p
           SET status = 'dismissed',
               updated_at = ${ctx.now}
          FROM superseded s
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = s.id`.execute(ctx.trx);
    }

    const summary = plainLine(input.summary, 600);
    const taskTitle = input.proposedTaskTitle ? plainLine(input.proposedTaskTitle, 240) || null : null;

    const { rows } = await sql<{ id: string }>`
      INSERT INTO ludy_crm.rep_mailbox_proposal (
        org_id, message_id, contact_id, deal_id, member_id, visibility,
        kind, summary, proposed_task_title, proposed_due_date, proposed_stage_id,
        confidence, tainted, actor_origin, status, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${msg.id}::uuid,
        ${msg.contact_id}::uuid,
        ${msg.deal_id}::uuid,
        ${msg.member_id}::uuid,
        ${effectiveProposalVisibility},
        ${input.kind},
        ${summary},
        ${taskTitle},
        ${input.proposedDueDate}::date,
        ${validStageId}::uuid,
        ${input.confidence},
        true,
        ${input.actorOrigin},
        'pending',
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, message_id, kind) DO UPDATE
        SET visibility = EXCLUDED.visibility,
            summary = EXCLUDED.summary,
            proposed_task_title = EXCLUDED.proposed_task_title,
            proposed_due_date = EXCLUDED.proposed_due_date,
            proposed_stage_id = EXCLUDED.proposed_stage_id,
            confidence = EXCLUDED.confidence,
            updated_at = EXCLUDED.updated_at
        WHERE ludy_crm.rep_mailbox_proposal.status = 'pending'
      RETURNING id`.execute(ctx.trx);

    ctx.audit({ messageId: msg.id, proposalId: rows[0]?.id ?? null, kind: input.kind, actorOrigin: input.actorOrigin });
    return { proposalId: rows[0]?.id ?? null };
  },
});

export const repMailboxProposalApprove = defineCommand({
  name: 'crm.rep_mailbox.proposal_approve',
  input: zRepMailboxProposalApproveInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxProposalDecisionResult> => {
    const userId = requireHumanUser(ctx);
    const { rows } = await sql<ProposalRow>`
      SELECT p.id, p.message_id, p.contact_id, p.deal_id, p.member_id, p.visibility,
             p.kind, p.summary, p.proposed_task_title, p.proposed_due_date, p.proposed_stage_id,
             s.name AS proposed_stage_name, p.confidence, p.tainted, p.actor_origin,
             p.status, p.decided_at, p.applied_task_id, p.created_at
        FROM ludy_crm.rep_mailbox_proposal p
        LEFT JOIN ludy_crm.pipeline_stage s ON s.org_id = p.org_id AND s.id = p.proposed_stage_id
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${input.proposalId}::uuid
       FOR UPDATE OF p`.execute(ctx.trx);

    const row = rows[0];
    if (!row) {
      throw new DomainError('PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất của Dy');
    }
    if (row.status !== 'pending') {
      throw new DomainError('PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
    }

    let appliedTaskId: string | null = null;
    let movedDealId: string | null = null;

    if (row.kind === 'follow_up_task' || row.kind === 'commitment') {
      const isPrivate = row.visibility === 'private_to_rep';
      // kernel.task rows are org-visible (including to viewers), so approving a private_to_rep proposal
      // must never leak the private email summary or AI-extracted title unless the rep explicitly typed one.
      const title = isPrivate
        ? plainLine(input.taskTitle ?? 'Theo dõi email khách hàng (riêng tư)', 240)
        : plainLine(input.taskTitle ?? row.proposed_task_title ?? row.summary, 240);
      if (!title) {
        throw new DomainError('TASK_TITLE_REQUIRED', 422, 'Cần tiêu đề công việc để phê duyệt đề xuất');
      }
      const dueDate = input.dueDate !== undefined ? input.dueDate : dateOnlyOf(row.proposed_due_date);
      const dueIso = toTaskDueIso(dueDate);
      if (isPrivate) {
        // Fixed neutral title or rep-typed title with no AI description stays untainted and leaks no private text.
        const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
          title,
          assigneePositionId: null,
          ...(dueIso ? { due: dueIso } : {}),
        });
        appliedTaskId = created.taskId;
      } else {
        // Shared proposals carry AI/email-derived text and MUST stay tainted via kernel.task.create_from_source
        // so later assignment to an agent-held position preserves taint isolation.
        const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_source', {
          sourceType: 'crm.rep_mailbox_message',
          sourceId: row.message_id,
          title,
          description: row.summary,
          ...(input.taskTitle === undefined ? { titleFromSource: true } : {}),
          positionId: null,
          due: dueIso ?? null,
        });
        appliedTaskId = created.taskId;
      }
    } else if (row.kind === 'deal_stage_change') {
      const targetStageId = input.stageId ?? row.proposed_stage_id;
      if (!row.deal_id || !targetStageId) {
        throw new DomainError('STAGE_REQUIRED', 422, 'Cần chọn giai đoạn mục tiêu cho cơ hội trước khi duyệt');
      }
      // Match crm.deal.move's lock order: acquire the per-org pipeline advisory lock BEFORE locking the deal row.
      await lockPipeline(ctx);
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal as d')
        .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
        .select(['d.id', 'd.version', 'd.closed_at', 's.kind as stage_kind'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.id', '=', row.deal_id)
        .forUpdate('d')
        .executeTakeFirst();
      if (!deal) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Cơ hội bán hàng không còn tồn tại');
      }
      if (deal.closed_at !== null || deal.stage_kind !== 'open') {
        throw new DomainError('DEAL_CLOSED', 409, 'Cơ hội bán hàng đã đóng, không thể tự động chuyển bước');
      }
      await ctx.run('crm.deal.move', {
        dealId: deal.id,
        stageId: targetStageId,
        version: deal.version,
      });
      movedDealId = deal.id;
    }

    const { rows: updatedRows } = await sql<ProposalRow>`
      UPDATE ludy_crm.rep_mailbox_proposal p
         SET status = 'approved',
             decided_by = ${userId}::uuid,
             decided_at = ${ctx.now},
             applied_task_id = ${appliedTaskId}::uuid,
             updated_at = ${ctx.now}
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${row.id}::uuid
      RETURNING p.id, p.message_id, p.contact_id, p.deal_id, p.member_id, p.visibility,
                p.kind, p.summary, p.proposed_task_title, p.proposed_due_date, p.proposed_stage_id,
                p.confidence, p.tainted, p.actor_origin, p.status, p.decided_at, p.applied_task_id, p.created_at`.execute(ctx.trx);

    const updated = updatedRows[0] ?? { ...row, status: 'approved' as const, decided_at: ctx.now, applied_task_id: appliedTaskId };
    ctx.audit({ proposalId: row.id, kind: row.kind, appliedTaskId, movedDealId });
    return zRepMailboxProposalDecisionResult.parse({
      proposal: toProposalView({ ...updated, proposed_stage_name: row.proposed_stage_name ?? null }, userId),
      appliedTaskId,
      movedDealId,
    });
  },
});

export const repMailboxProposalDismiss = defineCommand({
  name: 'crm.rep_mailbox.proposal_dismiss',
  input: zRepMailboxProposalDismissInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxProposalDecisionResult> => {
    const userId = requireHumanUser(ctx);
    const { rows } = await sql<ProposalRow>`
      UPDATE ludy_crm.rep_mailbox_proposal p
         SET status = 'dismissed',
             decided_by = ${userId}::uuid,
             decided_at = ${ctx.now},
             updated_at = ${ctx.now}
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${input.proposalId}::uuid
         AND p.status = 'pending'
      RETURNING p.id, p.message_id, p.contact_id, p.deal_id, p.member_id, p.visibility,
                p.kind, p.summary, p.proposed_task_title, p.proposed_due_date, p.proposed_stage_id,
                p.confidence, p.tainted, p.actor_origin, p.status, p.decided_at, p.applied_task_id, p.created_at`.execute(ctx.trx);

    const updated = rows[0];
    if (!updated) {
      throw new DomainError('PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất đang chờ xử lý');
    }
    ctx.audit({ proposalId: updated.id, kind: updated.kind, dismissed: true });
    return zRepMailboxProposalDecisionResult.parse({
      proposal: toProposalView({ ...updated, proposed_stage_name: null }, userId),
      appliedTaskId: null,
      movedDealId: null,
    });
  },
});

// ============================================================================
// Queries
// ============================================================================

export const repMailboxList = defineQuery({
  name: 'crm.rep_mailbox.list',
  input: z.strictObject({}),
  access: EDITORS,
  handler: async (ctx): Promise<RepMailboxConnectionView[]> => {
    const userId = requireHumanUser(ctx);
    const { rows } = await sql<ConnectionRow>`
      SELECT id, member_id, provider, mailbox_email, display_name, scopes,
             excluded_domains, default_visibility, sync_cursor, status, status_reason,
             sandbox_mode, expires_at, last_synced_at, connected_at, updated_at
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND member_id = ${userId}::uuid
       ORDER BY connected_at DESC, id DESC`.execute(ctx.trx);
    return rows.map(toConnectionView);
  },
});

async function loadTimeline(
  ctx: QueryContext,
  filter: { contactId?: string; dealId?: string },
  limit: number,
): Promise<RepMailboxTimelineResult> {
  const viewerUserId = requireHumanUser(ctx);
  const boundedLimit = Math.max(1, Math.min(100, limit));

  let contactClusterIds: string[] = [];
  if (!filter.dealId && filter.contactId) {
    const resolved = await resolveCanonicalPartyClusterIds(ctx, filter.contactId);
    contactClusterIds = resolved.length > 0 ? resolved : [filter.contactId];
  }

  const msgRows = filter.dealId
    ? await sql<MessageRow>`
        SELECT id, connection_id, member_id, provider_message_id, thread_id,
               contact_id, deal_id, direction, from_email, to_emails,
               subject, snippet, body_text, sent_at, visibility, delivery_status,
               send_error, created_at
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND deal_id = ${filter.dealId}::uuid
           AND (visibility = 'shared_with_crm' OR member_id = ${viewerUserId}::uuid)
         ORDER BY sent_at DESC, id DESC
         LIMIT ${boundedLimit}`.execute(ctx.trx)
    : await sql<MessageRow>`
        SELECT id, connection_id, member_id, provider_message_id, thread_id,
               contact_id, deal_id, direction, from_email, to_emails,
               subject, snippet, body_text, sent_at, visibility, delivery_status,
               send_error, created_at
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND contact_id = ANY(${contactClusterIds}::uuid[])
           AND (visibility = 'shared_with_crm' OR member_id = ${viewerUserId}::uuid)
         ORDER BY sent_at DESC, id DESC
         LIMIT ${boundedLimit}`.execute(ctx.trx);

  const propRows = filter.dealId
    ? await sql<ProposalRow>`
        SELECT p.id, p.message_id, p.contact_id, p.deal_id, p.member_id, p.visibility,
               p.kind, p.summary, p.proposed_task_title, p.proposed_due_date, p.proposed_stage_id,
               s.name AS proposed_stage_name, p.confidence, p.tainted, p.actor_origin,
               p.status, p.decided_at, p.applied_task_id, p.created_at
          FROM ludy_crm.rep_mailbox_proposal p
          LEFT JOIN ludy_crm.pipeline_stage s ON s.org_id = p.org_id AND s.id = p.proposed_stage_id
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.deal_id = ${filter.dealId}::uuid
           AND (p.visibility = 'shared_with_crm' OR p.member_id = ${viewerUserId}::uuid)
         ORDER BY (p.status = 'pending') DESC, p.created_at DESC
         LIMIT 50`.execute(ctx.trx)
    : await sql<ProposalRow>`
        SELECT p.id, p.message_id, p.contact_id, p.deal_id, p.member_id, p.visibility,
               p.kind, p.summary, p.proposed_task_title, p.proposed_due_date, p.proposed_stage_id,
               s.name AS proposed_stage_name, p.confidence, p.tainted, p.actor_origin,
               p.status, p.decided_at, p.applied_task_id, p.created_at
          FROM ludy_crm.rep_mailbox_proposal p
          LEFT JOIN ludy_crm.pipeline_stage s ON s.org_id = p.org_id AND s.id = p.proposed_stage_id
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.contact_id = ANY(${contactClusterIds}::uuid[])
           AND (p.visibility = 'shared_with_crm' OR p.member_id = ${viewerUserId}::uuid)
         ORDER BY (p.status = 'pending') DESC, p.created_at DESC
         LIMIT 50`.execute(ctx.trx);

  const activeConns =
    viewerUserId === null
      ? []
      : (
          await sql<{
            id: string;
            provider: RepMailboxProvider;
            mailbox_email: string;
            default_visibility: RepMailboxVisibility;
            sandbox_mode: boolean;
          }>`
            SELECT id, provider, mailbox_email, default_visibility, sandbox_mode
              FROM ludy_crm.rep_mailbox_connection
             WHERE org_id = ${ctx.orgId}::uuid
               AND member_id = ${viewerUserId}::uuid
               AND status = 'active'
             ORDER BY connected_at DESC`.execute(ctx.trx)
        ).rows;

  return zRepMailboxTimelineResult.parse({
    messages: msgRows.rows.map((r) => toMessageView(r, viewerUserId)),
    proposals: propRows.rows.map((r) => toProposalView(r, viewerUserId)),
    activeConnections: activeConns.map((c) => ({
      id: c.id,
      provider: c.provider,
      mailboxEmail: c.mailbox_email,
      defaultVisibility: c.default_visibility,
      sandboxMode: c.sandbox_mode,
    })),
  });
}

export const repMailboxContactEmails = defineQuery({
  name: 'crm.rep_mailbox.contact_emails',
  input: zRepMailboxContactEmailsInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxTimelineResult> => {
    return loadTimeline(ctx, { contactId: input.contactId }, input.limit ?? 50);
  },
});

export const repMailboxDealEmails = defineQuery({
  name: 'crm.rep_mailbox.deal_emails',
  input: zRepMailboxDealEmailsInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<RepMailboxTimelineResult> => {
    return loadTimeline(ctx, { dealId: input.dealId }, input.limit ?? 50);
  },
});

/** System query: loads connection state, sealed credential, pending replies, and known contact emails for sandbox/live sync. */
export const repMailboxWorkerContext = defineQuery({
  name: 'crm.rep_mailbox.worker_context',
  runsWhenOff: 'loads disconnecting mailbox metadata so the worker can revoke OAuth tokens while CRM is off or offboarding',
  input: z.strictObject({ connectionId: zId }),
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const { rows: connRows } = await sql<ConnectionRow>`
      SELECT id, member_id, provider, mailbox_email, display_name, scopes,
             excluded_domains, default_visibility, sync_cursor, status, status_reason,
             sandbox_mode, expires_at, last_synced_at, connected_at, updated_at
        FROM ludy_crm.rep_mailbox_connection
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${input.connectionId}::uuid`.execute(ctx.trx);
    const conn = connRows[0];
    if (!conn) return null;

    // Only disconnecting rows may be loaded when CRM is off or the org is not active.
    if (conn.status !== 'disconnecting') {
      const { rows: gateRows } = await sql<{ allowed: boolean }>`
        SELECT (t.status = 'active' AND NOT ('crm' = ANY(t.apps_off))) AS allowed
          FROM ludy_kernel.tenant t
         WHERE t.org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
      if (!gateRows[0]?.allowed) return null;
    }

    let cred: { key_id: string; envelope: Buffer } | null = null;
    if (!conn.sandbox_mode && (conn.status === 'active' || conn.status === 'disconnecting')) {
      const { rows: credRows } = await sql<{ key_id: string; envelope: Buffer }>`
        SELECT key_id, envelope FROM ludy_crm.rep_mailbox_credential_get(${conn.id}::uuid)`.execute(ctx.trx);
      cred = credRows[0] ?? null;
    }

    const pendingRows =
      conn.status === 'disconnecting'
        ? []
        : (
            await sql<MessageRow>`
              SELECT id, connection_id, member_id, provider_message_id, reply_to_provider_message_id, thread_id,
                     contact_id, deal_id, direction, from_email, to_emails,
                     subject, snippet, body_text, sent_at, visibility, delivery_status,
                     send_error, created_at
                FROM ludy_crm.rep_mailbox_message
               WHERE org_id = ${ctx.orgId}::uuid
                 AND connection_id = ${conn.id}::uuid
                 AND delivery_status = 'pending_send'
               ORDER BY created_at ASC
               LIMIT 20`.execute(ctx.trx)
          ).rows;

    // Provide a few existing contact emails so sandbox mode can synthesize realistic matching threads.
    const sampleContactEmails =
      conn.status !== 'disconnecting' && conn.sandbox_mode
        ? (
            await ctx.trx
              .selectFrom('ludy_kernel.party')
              .select(['name', 'email'])
              .where('org_id', '=', ctx.orgId)
              .where('erased_at', 'is', null)
              .where('duplicate_of', 'is', null)
              .where('email', 'is not', null)
              .orderBy('updated_at', 'desc')
              .limit(5)
              .execute()
          )
            .map((r) => ({ name: r.name, email: normalizeEmailAddress(r.email) }))
            .filter((r): r is { name: string; email: string } => r.email !== null)
        : [];

    return {
      connection: {
        id: conn.id,
        memberId: conn.member_id,
        provider: conn.provider,
        mailboxEmail: conn.mailbox_email,
        displayName: conn.display_name,
        syncCursor: conn.sync_cursor,
        status: conn.status,
        sandboxMode: conn.sandbox_mode,
        expiresAt: conn.expires_at ? isoOf(conn.expires_at) : null,
        lastSyncedAt: conn.last_synced_at ? isoOf(conn.last_synced_at) : null,
        connectedAt: isoOf(conn.connected_at),
        updatedAt: isoOf(conn.updated_at),
      },
      credential: cred
        ? { keyId: cred.key_id, envelope: Buffer.from(cred.envelope).toString('base64') }
        : null,
      pendingReplies: pendingRows.map((r) => ({
        id: r.id,
        providerMessageId: r.provider_message_id,
        threadId: r.thread_id,
        replyToProviderMessageId: r.reply_to_provider_message_id ?? null,
        fromEmail: r.from_email,
        toEmails: r.to_emails,
        subject: r.subject,
        bodyText: r.body_text,
        createdAt: isoOf(r.created_at),
      })),
      sampleContacts: sampleContactEmails,
    };
  },
});

/** System query: loads verified CRM context + candidate stages for Dy extraction on one synced message. */
export const repMailboxExtractContext = defineQuery({
  name: 'crm.rep_mailbox.extract_context',
  input: z.strictObject({ messageId: zId }),
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    const extractCutoff = new Date(Date.now() - EXTRACT_MAX_AGE_DAYS * 86_400_000);
    const { rows } = await sql<{
      id: string;
      member_id: string;
      thread_id: string;
      contact_id: string;
      contact_name: string;
      deal_id: string | null;
      deal_title: string | null;
      pipeline_id: string | null;
      stage_id: string | null;
      stage_name: string | null;
      direction: RepMailboxDirection;
      subject: string;
      body_text: string;
      sent_at: Date | string;
    }>`
      SELECT m.id, m.member_id, m.thread_id, m.contact_id, p.name AS contact_name, m.deal_id,
             d.title AS deal_title, s.pipeline_id, d.stage_id, s.name AS stage_name,
             m.direction, m.subject, m.body_text, m.sent_at
        FROM ludy_crm.rep_mailbox_message m
        JOIN ludy_kernel.party p ON p.org_id = m.org_id AND p.id = m.contact_id
        LEFT JOIN ludy_crm.deal d ON d.org_id = m.org_id AND d.id = m.deal_id AND d.closed_at IS NULL
        LEFT JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.id = ${input.messageId}::uuid
         AND m.direction = 'inbound'
         AND m.visibility = 'shared_with_crm'
         AND m.from_email <> ${ERASED_MAILBOX_MARKER}
         AND m.sent_at >= ${extractCutoff}
         AND p.erased_at IS NULL
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_crm.rep_mailbox_message newer
            WHERE newer.org_id = m.org_id
              AND newer.member_id = m.member_id
              AND newer.thread_id = m.thread_id
              AND newer.sent_at >= m.sent_at
              AND newer.id <> m.id
              AND (
                (
                  newer.direction = 'outbound'
                  AND newer.delivery_status IN ('sent', 'synced')
                  AND (newer.contact_id = m.contact_id OR m.from_email = ANY(newer.to_emails))
                )
                OR (
                  newer.direction = 'inbound'
                  AND newer.visibility = 'shared_with_crm'
                  AND newer.contact_id = m.contact_id
                  AND newer.from_email <> ${ERASED_MAILBOX_MARKER}
                  AND pg_catalog.lower(newer.from_email) = pg_catalog.lower(m.from_email)
                  AND (newer.sent_at > m.sent_at OR newer.id > m.id)
                )
              )
         )
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_crm.rep_mailbox_message ref_m
             JOIN ludy_crm.rep_mailbox_message newer
               ON newer.org_id = ref_m.org_id
              AND newer.member_id = ref_m.member_id
              AND newer.reply_to_provider_message_id = ref_m.provider_message_id
            WHERE ref_m.org_id = m.org_id
              AND ref_m.member_id = m.member_id
              AND ref_m.thread_id = m.thread_id
              AND ref_m.contact_id = m.contact_id
              AND ref_m.direction = 'inbound'
              AND newer.reply_to_provider_message_id IS NOT NULL
              AND newer.direction = 'outbound'
              AND newer.delivery_status IN ('sent', 'synced')
              AND newer.sent_at >= m.sent_at
              AND newer.sent_at >= ref_m.sent_at
              AND (newer.contact_id = m.contact_id OR m.from_email = ANY(newer.to_emails))
         )`.execute(ctx.trx);

    const row = rows[0];
    if (!row) return null;

    // Include up to 4 earlier unanswered shared_with_crm inbound messages from the same
    // (member_id, thread_id, contact_id, lower(from_email)) within the extraction window, excluding erased
    // placeholders, messages before any same-thread or provider-split outbound reply, and messages whose
    // proposals were already decided by the rep (#13216, #13316).
    const { rows: priorRows } = await sql<{
      id: string;
      subject: string;
      body_text: string;
      sent_at: Date | string;
    }>`
      WITH cur AS (
        SELECT org_id, id, member_id, thread_id, contact_id, from_email, sent_at
          FROM ludy_crm.rep_mailbox_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ${row.id}::uuid
      ),
      last_out AS (
        SELECT MAX(cutoff_sent_at) AS max_out_sent_at
          FROM (
            SELECT o.sent_at AS cutoff_sent_at
              FROM ludy_crm.rep_mailbox_message o
              CROSS JOIN cur
             WHERE o.org_id = cur.org_id
               AND o.member_id = cur.member_id
               AND o.thread_id = cur.thread_id
               AND o.direction = 'outbound'
               AND o.delivery_status IN ('sent', 'synced')
               AND (o.contact_id = cur.contact_id OR cur.from_email = ANY(o.to_emails))
               AND o.sent_at < cur.sent_at
            UNION ALL
            SELECT CASE WHEN o.sent_at < cur.sent_at THEN o.sent_at ELSE prev_ref.sent_at END AS cutoff_sent_at
              FROM ludy_crm.rep_mailbox_message prev_ref
              CROSS JOIN cur
              JOIN ludy_crm.rep_mailbox_message o
                ON o.org_id = cur.org_id
               AND o.member_id = cur.member_id
               AND o.reply_to_provider_message_id = prev_ref.provider_message_id
             WHERE prev_ref.org_id = cur.org_id
               AND prev_ref.member_id = cur.member_id
               AND prev_ref.thread_id = cur.thread_id
               AND prev_ref.contact_id = cur.contact_id
               AND prev_ref.direction = 'inbound'
               AND prev_ref.sent_at <= cur.sent_at
               AND prev_ref.id <> cur.id
               AND (prev_ref.sent_at < cur.sent_at OR prev_ref.id < cur.id)
               AND o.reply_to_provider_message_id IS NOT NULL
               AND o.direction = 'outbound'
               AND o.delivery_status IN ('sent', 'synced')
               AND o.sent_at >= prev_ref.sent_at
               AND (o.contact_id = cur.contact_id OR cur.from_email = ANY(o.to_emails))
          ) all_out
      ),
      recent_prior AS (
        SELECT prev.id, prev.subject, prev.body_text, prev.sent_at
          FROM ludy_crm.rep_mailbox_message prev
          CROSS JOIN cur
          CROSS JOIN last_out
         WHERE prev.org_id = cur.org_id
           AND prev.member_id = cur.member_id
           AND prev.thread_id = cur.thread_id
           AND prev.contact_id = cur.contact_id
           AND prev.direction = 'inbound'
           AND prev.visibility = 'shared_with_crm'
           AND cur.from_email <> ${ERASED_MAILBOX_MARKER}
           AND prev.from_email <> ${ERASED_MAILBOX_MARKER}
           AND pg_catalog.lower(prev.from_email) = pg_catalog.lower(cur.from_email)
           AND prev.sent_at >= ${extractCutoff}
           AND (last_out.max_out_sent_at IS NULL OR prev.sent_at > last_out.max_out_sent_at)
           AND prev.id <> cur.id
           AND (prev.sent_at < cur.sent_at OR (prev.sent_at = cur.sent_at AND prev.id < cur.id))
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_crm.rep_mailbox_message o
              WHERE o.org_id = prev.org_id
                AND o.member_id = prev.member_id
                AND o.reply_to_provider_message_id = prev.provider_message_id
                AND o.direction = 'outbound'
                AND o.delivery_status IN ('sent', 'synced')
                AND o.sent_at >= prev.sent_at
                AND (o.contact_id = prev.contact_id OR prev.from_email = ANY(o.to_emails))
           )
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_crm.rep_mailbox_proposal dp
               JOIN ludy_crm.rep_mailbox_message handled_m
                 ON handled_m.org_id = dp.org_id
                AND handled_m.id = dp.message_id
              WHERE dp.org_id = prev.org_id
                AND dp.member_id = prev.member_id
                AND handled_m.member_id = prev.member_id
                AND handled_m.thread_id = prev.thread_id
                AND handled_m.contact_id = prev.contact_id
                AND handled_m.direction = 'inbound'
                AND pg_catalog.lower(handled_m.from_email) = pg_catalog.lower(prev.from_email)
                AND (dp.decided_at IS NOT NULL OR (dp.kind = 'commitment' AND dp.status = 'pending'))
                AND (handled_m.sent_at > prev.sent_at OR (handled_m.sent_at = prev.sent_at AND handled_m.id >= prev.id))
                AND (handled_m.sent_at < cur.sent_at OR (handled_m.sent_at = cur.sent_at AND handled_m.id < cur.id))
           )
         ORDER BY prev.sent_at DESC, prev.id DESC
         LIMIT 4
      )
      SELECT id, subject, body_text, sent_at
        FROM recent_prior
       ORDER BY sent_at ASC, id ASC`.execute(ctx.trx);

    let candidateStages: Array<{ id: string; name: string }> = [];
    if (row.pipeline_id) {
      const stages = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('pipeline_id', '=', row.pipeline_id)
        .where('kind', '=', 'open')
        .orderBy('position', 'asc')
        .execute();
      candidateStages = stages.filter((s) => s.id !== row.stage_id);
    }

    const { rows: aiGateRows } = await sql<{ ai_stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1
            FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (
               k.scope = 'org'
               OR (k.scope = 'module' AND k.target = 'crm')
             )
        )
      ) AS ai_stopped`.execute(ctx.trx);

    return {
      messageId: row.id,
      contactId: row.contact_id,
      contactName: row.contact_name,
      dealId: row.deal_id,
      dealTitle: row.deal_title,
      currentStageName: row.stage_name,
      candidateStages,
      direction: row.direction,
      subject: row.subject,
      bodyText: row.body_text,
      sentAtIso: isoOf(row.sent_at),
      priorInboundMessages: priorRows.map((p) => ({
        id: p.id,
        subject: p.subject,
        bodyText: p.body_text,
        sentAtIso: isoOf(p.sent_at),
      })),
      aiAllowed: aiGateRows[0]?.ai_stopped !== true,
    };
  },
});

export const repMailboxCommands = [
  repMailboxOAuthBegin,
  repMailboxOAuthConsume,
  repMailboxConnect,
  repMailboxUpdateSettings,
  repMailboxSetPaused,
  repMailboxSyncRequest,
  repMailboxDisconnect,
  repMailboxFinishDisconnect,
  repMailboxMarkConnection,
  repMailboxIngestBatch,
  repMailboxReplySend,
  repMailboxReplyClaim,
  repMailboxReplyMark,
  repMailboxSetVisibility,
  repMailboxProposalStage,
  repMailboxProposalApprove,
  repMailboxProposalDismiss,
];

export const repMailboxQueries = [
  repMailboxList,
  repMailboxContactEmails,
  repMailboxDealEmails,
  repMailboxWorkerContext,
  repMailboxExtractContext,
];
