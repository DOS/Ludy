// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command handler for eSign Slice 95d / ADR-0069 Phase 1d (#9230):
// records non-PII post-seal hash anchor receipts in ludy_sign.envelope_anchor_receipt.
// Confidential hr_contract and meeting_minutes envelopes are refused as defense in depth.
import {
  mcpWakeUrlProblem,
  tableWrite,
  zSignAnchorRecordInput,
  type SignAnchorRecordResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { signManifest } from './manifest.ts';
import type { SignCommandList } from './shared.ts';

const EXCLUDED_SOURCE_KINDS = new Set(['hr_contract', 'meeting_minutes']);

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
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SignAnchorRecordResult> => {
    assertAnchorSystem(ctx);

    const explorerTemplate = input.explorerUrlTemplate ?? null;
    if (explorerTemplate !== null) {
      const probeTx = input.txId ?? 'probe';
      if (formatSafeAnchorExplorerUrl(explorerTemplate, probeTx) === null) {
        throw new DomainError('SIGN_ANCHOR_UNSAFE_URL', 422, 'Anchor explorer URL template must be a valid public HTTPS URL');
      }
    }

    let anchoredAtDate: Date | null = null;
    if (input.anchoredAt !== undefined && input.anchoredAt !== null) {
      const parsed = Date.parse(input.anchoredAt);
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
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', input.envelopeId)
      .executeTakeFirst();

    // Never downgrade an already settled anchored receipt to pending or failed.
    if (existing?.status === 'anchored' && input.status !== 'anchored') {
      return { envelopeId: input.envelopeId, status: 'anchored', recorded: false };
    }

    const now = new Date();
    const proofJson = JSON.stringify(input.merkleProof);

    if (existing) {
      await ctx.trx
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
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', input.envelopeId)
        .execute();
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
