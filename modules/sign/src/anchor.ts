// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command handler for eSign Slice 95d / ADR-0069 Phase 1d (#9230):
// records non-PII post-seal hash anchor receipts in ludy_sign.envelope_anchor_receipt.
// Confidential hr_contract and meeting_minutes envelopes are refused as defense in depth.
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  mcpWakeUrlProblem,
  tableWrite,
  zSignAnchorRecordInput,
  type SignAnchorRecordResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
export function isSimulatedSandboxAnchorReceipt(receipt: { providerId?: string | null; txId?: string | null }): boolean {
  return receipt.providerId === 'sandbox' || (typeof receipt.txId === 'string' && receipt.txId.startsWith('sbx-anchor-'));
}
import { signManifest } from './manifest.ts';
import type { SignCommandList } from './shared.ts';

const EXCLUDED_SOURCE_KINDS = new Set(['hr_contract', 'meeting_minutes']);
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const MERKLE_LEAF_PREFIX = Buffer.from([0x00]);
const MERKLE_NODE_PREFIX = Buffer.from([0x01]);
const MAX_MERKLE_PROOF_DEPTH = 64;

function parseStrictIso8601(raw: string | undefined | null): number {
  if (!raw) return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!match) return NaN;

  const year = parseInt(match[1] || '', 10);
  const month = parseInt(match[2] || '', 10);
  const day = parseInt(match[3] || '', 10);
  const hour = parseInt(match[4] || '', 10);
  const minute = parseInt(match[5] || '', 10);
  const second = parseInt(match[6] || '', 10);
  const tz = match[7] || '';

  if (tz !== 'Z') {
    const tzHours = parseInt(tz.slice(1, 3), 10);
    const tzMinutes = parseInt(tz.slice(4, 6), 10);
    if (tzHours > 23 || tzMinutes > 59) return NaN;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (year >= 0 && year < 100) {
    checkDate.setUTCFullYear(year);
  }
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day ||
    checkDate.getUTCHours() !== hour ||
    checkDate.getUTCMinutes() !== minute ||
    checkDate.getUTCSeconds() !== second
  ) {
    return NaN;
  }

  return Date.parse(raw);
}


// Constant-time verification of a domain-separated SHA-256 Merkle inclusion proof (ADR-0069 section 4.3).
export function verifyAnchorMerkleProof(
  digestHex: string,
  proof: unknown,
  expectedRoot: string,
): boolean {
  if (!SHA256_LOWER_HEX_RE.test(digestHex) || !SHA256_LOWER_HEX_RE.test(expectedRoot)) {
    return false;
  }
  if (!Array.isArray(proof) || proof.length > MAX_MERKLE_PROOF_DEPTH) {
    return false;
  }
  let current = createHash('sha256')
    .update(MERKLE_LEAF_PREFIX)
    .update(Buffer.from(digestHex, 'hex'))
    .digest('hex');

  for (let i = 0; i < proof.length; i += 1) {
    const step = proof[i] as { position?: unknown; siblingSha256?: unknown } | null;
    if (
      step === null ||
      typeof step !== 'object' ||
      (step.position !== 'left' && step.position !== 'right') ||
      typeof step.siblingSha256 !== 'string' ||
      !SHA256_LOWER_HEX_RE.test(step.siblingSha256)
    ) {
      return false;
    }
    const left = step.position === 'left' ? step.siblingSha256 : current;
    const right = step.position === 'left' ? current : step.siblingSha256;
    current = createHash('sha256')
      .update(MERKLE_NODE_PREFIX)
      .update(Buffer.from(left, 'hex'))
      .update(Buffer.from(right, 'hex'))
      .digest('hex');
  }

  return timingSafeEqual(Buffer.from(current, 'hex'), Buffer.from(expectedRoot, 'hex'));
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Formats a safe HTTPS explorer URL from a template containing `{txId}` using the kernel-contract SSRF URL checker.
export function formatSafeAnchorExplorerUrl(
  template: string | null | undefined,
  txId: string | null | undefined,
): string | null {
  if (typeof template !== 'string' || typeof txId !== 'string') return null;
  const trimmedTemplate = template.trim();
  const trimmedTxId = txId.trim();
  if (
    trimmedTemplate.length === 0 ||
    trimmedTemplate.length > 500 ||
    trimmedTxId.length === 0 ||
    trimmedTxId.length > 256 ||
    hasControlChar(trimmedTemplate) ||
    hasControlChar(trimmedTxId) ||
    !trimmedTemplate.includes('{txId}')
  ) {
    return null;
  }
  const probeRaw = trimmedTemplate.replaceAll('{txId}', 'probe');
  if (mcpWakeUrlProblem(probeRaw) !== null) return null;
  const finalRaw = trimmedTemplate.replaceAll('{txId}', encodeURIComponent(trimmedTxId));
  if (mcpWakeUrlProblem(finalRaw) !== null) return null;
  try {
    const probeUrl = new URL(probeRaw);
    const finalUrl = new URL(finalRaw);
    if (probeUrl.origin !== finalUrl.origin) return null;
    return finalUrl.toString();
  } catch {
    return null;
  }
}

function assertAnchorSystem(ctx: CommandContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only the background worker can record hash anchor receipts');
  }
}

const signAnchorRecord = defineCommand({
  name: 'sign.anchor.record',
  runsWhenOff: 'records the outcome of an external hash-anchor call already made, so a settled anchor receipt is not lost when eSign is switched off',
  input: zSignAnchorRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'sign.envelope_anchor_receipt', id: input.envelopeId }),
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_anchor_receipt', [
      'org_id',
      'envelope_id',
      'sealed_sha256',
      'provider_id',
      'provider_kind',
      'status',
      'tx_id',
      'block_ref',
      'merkle_root',
      'merkle_proof_json',
      'explorer_url_template',
      'anchored_at',
      'error_message',
      'batch_id',
      'attempt_count',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SignAnchorRecordResult> => {
    assertAnchorSystem(ctx);

    if (
      (input.status === 'pending' || input.status === 'anchored') &&
      !verifyAnchorMerkleProof(input.sealedSha256, input.merkleProof, input.merkleRoot)
    ) {
      throw new DomainError('SIGN_ANCHOR_INVALID_PROOF', 422, 'Merkle inclusion proof does not match sealedSha256 and merkleRoot');
    }

    let explorerTemplate: string | null = null;
    if (input.explorerUrlTemplate !== undefined && input.explorerUrlTemplate !== null) {
      const normalized = input.explorerUrlTemplate.trim().replace(/^https:\/\//i, 'https://');
      const probeTx = input.txId ?? 'probe';
      if (
        !normalized.startsWith('https://') ||
        normalized.includes('#') ||
        formatSafeAnchorExplorerUrl(normalized, probeTx) === null
      ) {
        throw new DomainError('SIGN_ANCHOR_UNSAFE_URL', 422, 'Anchor explorer URL template must be a valid public HTTPS URL');
      }
      explorerTemplate = normalized;
    }

    let anchoredAtDate: Date | null = null;
    if (input.anchoredAt !== undefined && input.anchoredAt !== null) {
      const parsed = parseStrictIso8601(input.anchoredAt);
      if (Number.isNaN(parsed)) {
        throw new DomainError('SIGN_ANCHOR_INVALID_TIMESTAMP', 422, 'anchoredAt must be a valid ISO-8601 timestamp');
      }
      anchoredAtDate = new Date(parsed);
    }

    const envelope = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'seal_status', 'sealed_sha256', 'source_kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (
      !envelope ||
      envelope.status !== 'completed' ||
      envelope.seal_status !== 'sealed' ||
      envelope.sealed_sha256 !== input.sealedSha256
    ) {
      return { envelopeId: input.envelopeId, status: input.status, recorded: false };
    }

    if (EXCLUDED_SOURCE_KINDS.has(envelope.source_kind)) {
      return { envelopeId: input.envelopeId, status: 'skipped', recorded: false };
    }

    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_anchor_receipt')
      .select(['id', 'status', 'provider_id', 'tx_id', 'attempt_count', 'batch_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    const existingIsSandbox = existing ? isSimulatedSandboxAnchorReceipt({ providerId: existing.provider_id, txId: existing.tx_id ?? null }) : false;
    const newIsSandbox = isSimulatedSandboxAnchorReceipt({ providerId: input.providerId, txId: input.txId ?? null });

    // Once settled as 'anchored', the receipt is immutable: never downgrade or overwrite it,
    // unless the existing receipt is a simulated sandbox one and the new one is real (not sandbox).
    if (existing?.status === 'anchored') {
      if (!existingIsSandbox || newIsSandbox) {
        return { envelopeId: input.envelopeId, status: 'anchored', recorded: false };
      }
    }

    const now = new Date();
    const proofJson = JSON.stringify(input.merkleProof);

    if (existing) {
      let nextAttemptCount = existing.attempt_count ?? 0;
      if (input.incrementAttempt === true) {
        nextAttemptCount = Math.min(nextAttemptCount + 1, 100);
      }

      const baseQuery = ctx.trx
        .updateTable('ludy_sign.envelope_anchor_receipt')
        .set({
          sealed_sha256: input.sealedSha256,
          provider_id: input.providerId,
          provider_kind: input.providerKind,
          status: input.status,
          tx_id: input.txId ?? null,
          block_ref: input.blockRef ?? null,
          merkle_root: input.merkleRoot,
          merkle_proof_json: proofJson,
          explorer_url_template: explorerTemplate,
          anchored_at: anchoredAtDate,
          error_message: input.errorMessage ?? null,
          batch_id: input.batchId !== undefined ? input.batchId : existing.batch_id,
          attempt_count: nextAttemptCount,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', input.envelopeId);

      const query = (existing.status === 'anchored' && existingIsSandbox && !newIsSandbox)
        ? baseQuery
        : baseQuery.where('status', '!=', 'anchored');

      const updated = await query.returning('id').executeTakeFirst();
      if (!updated) {
        return { envelopeId: input.envelopeId, status: 'anchored', recorded: false };
      }
    } else {
      await ctx.trx
        .insertInto('ludy_sign.envelope_anchor_receipt')
        .values({
          org_id: ctx.orgId,
          envelope_id: input.envelopeId,
          sealed_sha256: input.sealedSha256,
          provider_id: input.providerId,
          provider_kind: input.providerKind,
          status: input.status,
          tx_id: input.txId ?? null,
          block_ref: input.blockRef ?? null,
          merkle_root: input.merkleRoot,
          merkle_proof_json: proofJson,
          explorer_url_template: explorerTemplate,
          anchored_at: anchoredAtDate,
          error_message: input.errorMessage ?? null,
          batch_id: input.batchId ?? null,
          attempt_count: input.incrementAttempt ? 1 : 0,
        })
        .execute();
    }

    ctx.audit({
      envelopeId: input.envelopeId,
      providerId: input.providerId,
      providerKind: input.providerKind,
      status: input.status,
      merkleRoot: input.merkleRoot,
      txId: input.txId ?? null,
      blockRef: input.blockRef ?? null,
    });

    return {
      envelopeId: input.envelopeId,
      status: input.status,
      recorded: true,
    };
  },
});

export const signAnchorCommands: SignCommandList = [signAnchorRecord];
