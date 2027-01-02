// SPDX-License-Identifier: AGPL-3.0-only
// Background reclassification of pre-#13671 inline raster attachments whose Content-ID is unused
// in the message's sanitized HTML (#14231, follow-up to #13671/#13675, Refs #13355).
// Reads each message's verified HTML blob from object storage and calls mail.attachment.reclassify_inline
// only for candidates whose normalized Content-ID does not appear in any <img src="cid:...">.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { EXTRACT_LIMITS, mailCidImageRefs, normalizeMailCid } from '@ludy/extract-contract';
import { MAIL_INLINE_RECLASSIFY_MAX_IDS, type MailInlineImageReclassifyResult } from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  DomainError,
  mailKey,
  readVerified,
  type BlobStore,
  type Runtime,
  type SystemActor,
} from '@ludy/kernel-runtime';

export const MAIL_INLINE_RECLASSIFY_SWEEP_MS = 10 * 60_000;
export const MAIL_INLINE_RECLASSIFY_BATCH_LIMIT = 50;
// Same 2 MiB ceiling enforced when serving sanitized HTML in GET /api/mail/message-preview.
const MAX_SANITIZED_HTML_BYTES = 2 * 1024 * 1024;
const ROUND_PAUSE_MS = 24 * 60 * 60_000;
const MAX_TRANSIENT_RETRIES = 3;
const MAX_FAILURE_ENTRIES = 1000;
const ACTOR: SystemActor = { type: 'system', component: 'mail.inline_reclassify' };

export interface MailInlineReclassifyCandidate {
  id: string;
  contentId: string;
  sizeBytes?: number;
}

export interface MailInlineReclassifyState {
  // The message id the next pass starts after; null starts a new round from the first message.
  afterMessageId: string | null;
  // No pass before this time (milliseconds since the epoch): set when a round ends.
  pausedUntil: number;
  // Transient failure counts per message id in the current round so one persistent object error never stalls forever.
  failures?: Map<string, number>;
}

/** Validates that a mail HTML storage key belongs to `orgId` and ends with a 64-hex SHA-256 digest. */
export function parseOrgMailHtmlKey(orgId: string, storageKey: string): { key: string; sha256: string } | null {
  const lower = storageKey.toLowerCase();
  const prefix = `mail/${orgId.toLowerCase()}/`;
  if (!lower.startsWith(prefix)) return null;
  const sha256 = lower.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (lower !== mailKey(orgId.toLowerCase(), sha256)) return null;
  return { key: storageKey, sha256 };
}

/**
 * Returns IDs of candidate inline raster attachments whose normalized Content-ID is not referenced by
 * any `<img src="cid:...">` tag in `sanitizedHtml`. When `sanitizedHtml` is null (a plain-text-only
 * non-draft, non-erased message), Ludy Mail never renders `cid:` images, so all candidates are unused.
 */
export function findUnusedInlineAttachmentIds(
  sanitizedHtml: string | null,
  candidates: readonly MailInlineReclassifyCandidate[],
): string[] {
  if (candidates.length === 0) return [];
  if (sanitizedHtml === null) {
    return candidates.map((candidate) => candidate.id);
  }
  const referenced = new Set(mailCidImageRefs(sanitizedHtml));
  // Match mail-inline-images.ts: only the first part per Content-ID (ordered by created_at, id) that fits the preview byte caps is embedded.
  const keptCids = new Set<string>();
  let keptBytes = 0;
  const unused: string[] = [];
  for (const candidate of candidates) {
    const cid = normalizeMailCid(candidate.contentId);
    const sizeBytes = candidate.sizeBytes;
    const fitsSizeCap =
      sizeBytes === undefined ||
      (sizeBytes > 0 &&
        sizeBytes <= EXTRACT_LIMITS.maxMailInlineImageBytes &&
        keptBytes + sizeBytes <= EXTRACT_LIMITS.maxMailInlineImagesTotalBytes);
    if (cid === null || !referenced.has(cid) || keptCids.has(cid) || !fitsSizeCap) {
      unused.push(candidate.id);
      continue;
    }
    keptCids.add(cid);
    if (sizeBytes !== undefined) keptBytes += sizeBytes;
  }
  return unused;
}

function parseCandidates(raw: unknown): MailInlineReclassifyCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: MailInlineReclassifyCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id === 'string' && typeof rec.contentId === 'string') {
      const parsedSize =
        typeof rec.sizeBytes === 'number' && Number.isFinite(rec.sizeBytes) && rec.sizeBytes >= 0
          ? rec.sizeBytes
          : undefined;
      out.push(
        parsedSize === undefined
          ? { id: rec.id, contentId: rec.contentId }
          : { id: rec.id, contentId: rec.contentId, sizeBytes: parsedSize },
      );
    }
  }
  return out;
}

function isPermanentBlobFailure(error: unknown): boolean {
  return (
    error instanceof BlobNotFoundError ||
    error instanceof BlobIntegrityError ||
    error instanceof BlobTooLargeError
  );
}

function safeErrorLabel(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function recordTransientFailure(failures: Map<string, number>, messageId: string): boolean {
  if (!failures.has(messageId) && failures.size >= MAX_FAILURE_ENTRIES) {
    failures.clear();
  }
  const next = (failures.get(messageId) ?? 0) + 1;
  failures.set(messageId, next);
  return next < MAX_TRANSIENT_RETRIES;
}

/**
 * Runs one pass of at most MAIL_INLINE_RECLASSIFY_BATCH_LIMIT messages.
 * Permanent errors (invalid org key, missing/corrupt/oversized/non-UTF-8 HTML blob) are skipped and the
 * cursor advances so one bad blob never stalls the sweep. Transient errors are retried up to
 * MAX_TRANSIENT_RETRIES times before advancing the cursor for the rest of the round.
 */
export async function reclassifyUnusedMailInlineImages(
  deps: { runtime: Pick<Runtime, 'execute'>; workerDb: Db; store: BlobStore },
  state: MailInlineReclassifyState,
): Promise<{ reclassified: number; messages: number; skipped: number }> {
  const now = Date.now();
  if (now < state.pausedUntil) return { reclassified: 0, messages: 0, skipped: 0 };

  const failures = state.failures ?? new Map<string, number>();
  state.failures = failures;

  const { rows } = await sql<{
    org_id: string;
    mailbox_id: string;
    message_id: string;
    sanitized_html_key: string | null;
    candidates: unknown;
  }>`
    SELECT org_id, mailbox_id, message_id, sanitized_html_key, candidates
    FROM ludy_mail.inline_images_reclassify_due(${state.afterMessageId}::uuid, ${MAIL_INLINE_RECLASSIFY_BATCH_LIMIT}::int)
  `.execute(deps.workerDb);

  const out = { reclassified: 0, messages: 0, skipped: 0 };
  let shouldRetry = false;

  for (const row of rows) {
    const candidates = parseCandidates(row.candidates);
    if (candidates.length === 0) continue;

    let sanitizedHtml: string | null = null;
    if (row.sanitized_html_key !== null) {
      const parsedKey = parseOrgMailHtmlKey(row.org_id, row.sanitized_html_key);
      if (!parsedKey) {
        out.skipped += 1;
        console.warn(`[mail-inline-reclassify] msg ${row.message_id.slice(0, 8)} skipped (invalid_storage_key)`);
        continue;
      }
      try {
        const bytes = await readVerified(
          deps.store,
          { key: parsedKey.key, generation: null, sha256: parsedKey.sha256 },
          MAX_SANITIZED_HTML_BYTES,
        );
        try {
          sanitizedHtml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (decodeError) {
          out.skipped += 1;
          console.warn(
            `[mail-inline-reclassify] msg ${row.message_id.slice(0, 8)} skipped (invalid_utf8:${safeErrorLabel(decodeError)})`,
          );
          continue;
        }
      } catch (error) {
        out.skipped += 1;
        if (!isPermanentBlobFailure(error)) {
          if (recordTransientFailure(failures, row.message_id)) {
            shouldRetry = true;
          }
        }
        console.warn(`[mail-inline-reclassify] msg ${row.message_id.slice(0, 8)} skipped (${safeErrorLabel(error)})`);
        continue;
      }
    }

    const unusedIds = findUnusedInlineAttachmentIds(sanitizedHtml, candidates);
    if (unusedIds.length === 0) {
      failures.delete(row.message_id);
      continue;
    }

    let messageUpdated = 0;
    let messageFailed = false;
    for (let offset = 0; offset < unusedIds.length; offset += MAIL_INLINE_RECLASSIFY_MAX_IDS) {
      const chunk = unusedIds.slice(offset, offset + MAIL_INLINE_RECLASSIFY_MAX_IDS);
      try {
        const res = await deps.runtime.execute<MailInlineImageReclassifyResult>(
          'mail.attachment.reclassify_inline',
          {
            mailboxId: row.mailbox_id,
            messageId: row.message_id,
            expectedSanitizedHtmlKey: row.sanitized_html_key,
            attachmentIds: chunk,
          },
          { actor: ACTOR, orgId: row.org_id },
        );
        messageUpdated += res.updatedCount;
      } catch (error) {
        out.skipped += 1;
        messageFailed = true;
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          console.warn(`[mail-inline-reclassify] msg ${row.message_id.slice(0, 8)} skipped (MODULE_OFF)`);
        } else {
          if (recordTransientFailure(failures, row.message_id)) {
            shouldRetry = true;
          }
          console.warn(`[mail-inline-reclassify] msg ${row.message_id.slice(0, 8)} update failed (${safeErrorLabel(error)})`);
        }
        break;
      }
    }

    if (!messageFailed) {
      failures.delete(row.message_id);
    }
    if (messageUpdated > 0) {
      out.reclassified += messageUpdated;
      out.messages += 1;
    }
  }

  if (shouldRetry) return out;
  if (rows.length < MAIL_INLINE_RECLASSIFY_BATCH_LIMIT) {
    state.afterMessageId = null;
    state.pausedUntil = now + ROUND_PAUSE_MS;
    failures.clear();
  } else {
    state.afterMessageId = rows.at(-1)?.message_id ?? null;
  }
  return out;
}
