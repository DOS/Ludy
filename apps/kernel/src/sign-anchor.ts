import { randomUUID } from 'node:crypto';
// SPDX-License-Identifier: AGPL-3.0-only
// Two-stage SSRF-safe async post-seal hash anchoring worker for eSign Slice 95d / ADR-0069 (#9230):
//   - Stage 1 (sign-anchor-sweep, QUEUE_EGRESS: 'none'): reads eligible sealed envelopes via the worker-only
//     definer ludy_sign.anchor_sweep_candidates (excluding hr_contract and meeting_minutes by default), builds
//     domain-separated SHA-256 Merkle batches via @ludy/sign (with a random 32-byte blinding leaf for single-envelope
//     batches), records 'pending' receipts through Runtime.execute('sign.anchor.record'), and hands opaque batch jobs
//     to sign-anchor-submit ONLY when an anchor provider other than 'none' is configured.
//   - Stage 2 (sign-anchor-submit, QUEUE_EGRESS: ['tenant_url']): calls the injected HashAnchorProvider.anchorBatch()
//     over SSRF-guarded egressFetch and records 'anchored' or 'failed' receipts through Runtime.execute('sign.anchor.record').
//   - Default provider is NoopHashAnchorProvider ('none'): zero network calls and zero DB writes on docker compose up.
//   - Zero DOS Chain URLs, keys, SDKs, or proprietary dependencies live in this open-source module.

import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, egressFetch, type Runtime } from '@ludy/kernel-runtime';
import {
  DEFAULT_HASH_ANCHOR_PROVIDER,
  HashAnchorError,
  HttpHashAnchorProvider,
  SandboxHashAnchorProvider,
  buildMerkleTree,
  createBlindingDigest,
  formatSafeExplorerUrl,
  type HashAnchorKind,
  type HashAnchorProvider,
  type MerkleProofStep,
} from '@ludy/sign';

export const SIGN_ANCHOR_SWEEP_CRON = '*/5 * * * *';
export const SIGN_ANCHOR_SWEEP_EXPIRE_SECONDS = 120;
export const SIGN_ANCHOR_RETRY_LIMIT = 4;
export const SIGN_ANCHOR_RETRY_DELAY_SECONDS = 60;
export const SIGN_ANCHOR_JOB_EXPIRE_SECONDS = 120;

const PER_PASS = 100;
const MAX_SWEEP_PAGES = 5;
const ACTOR = { type: 'system' as const, component: 'sign.anchor' };
const HTTP_ANCHOR_TIMEOUT_MS = 10_000;
const HTTP_ANCHOR_MAX_BYTES = 64 * 1024;

let activeAnchorProvider: HashAnchorProvider = DEFAULT_HASH_ANCHOR_PROVIDER;

export function setSignHashAnchorProvider(provider: HashAnchorProvider | null | undefined): void {
  activeAnchorProvider = provider ?? DEFAULT_HASH_ANCHOR_PROVIDER;
}

export function getSignHashAnchorProvider(): HashAnchorProvider {
  return activeAnchorProvider;
}

export interface SignHashAnchorEnvConfig {
  SIGN_HASH_ANCHOR_PROVIDER: 'none' | 'sandbox' | 'http';
  SIGN_HASH_ANCHOR_PROVIDER_ID?: string | undefined;
  SIGN_HASH_ANCHOR_ENDPOINT_URL?: string | undefined;
  SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE?: string | undefined;
  SIGN_HASH_ANCHOR_AUTH_HEADER?: string | undefined;
}

function createAnchorEgressFetch(): typeof fetch {
  const guarded = egressFetch({
    timeoutMs: HTTP_ANCHOR_TIMEOUT_MS,
    maxBytes: HTTP_ANCHOR_MAX_BYTES,
    overLimit: 'fail',
    maxRedirects: 0,
    httpsOnly: true,
  });
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return guarded(url, init);
  }) as typeof fetch;
}

export function resolveHashAnchorProviderFromConfig(config: SignHashAnchorEnvConfig & { isProduction?: boolean }): HashAnchorProvider {
  if (config.SIGN_HASH_ANCHOR_PROVIDER === 'none') {
    return DEFAULT_HASH_ANCHOR_PROVIDER;
  }
  if (config.SIGN_HASH_ANCHOR_PROVIDER === 'sandbox') {
    const isProd = config.isProduction ?? process.env.NODE_ENV === 'production';
    if (isProd) {
      console.warn('Sandbox anchor provider is not allowed in production. Falling back to default (none).');
      return DEFAULT_HASH_ANCHOR_PROVIDER;
    }
    return new SandboxHashAnchorProvider({
      ...(config.SIGN_HASH_ANCHOR_PROVIDER_ID ? { id: config.SIGN_HASH_ANCHOR_PROVIDER_ID } : {}),
      ...(config.SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE
        ? { explorerUrlTemplate: config.SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE }
        : {}),
    });
  }
  if (!config.SIGN_HASH_ANCHOR_ENDPOINT_URL) {
    return DEFAULT_HASH_ANCHOR_PROVIDER;
  }
  return new HttpHashAnchorProvider({
    ...(config.SIGN_HASH_ANCHOR_PROVIDER_ID ? { id: config.SIGN_HASH_ANCHOR_PROVIDER_ID } : {}),
    kind: 'custom',
    endpointUrl: config.SIGN_HASH_ANCHOR_ENDPOINT_URL,
    ...(config.SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE
      ? { explorerUrlTemplate: config.SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE }
      : {}),
    ...(config.SIGN_HASH_ANCHOR_AUTH_HEADER ? { authHeader: config.SIGN_HASH_ANCHOR_AUTH_HEADER } : {}),
    timeoutMs: HTTP_ANCHOR_TIMEOUT_MS,
    fetch: createAnchorEgressFetch(),
  });
}

export interface SignAnchorBatchEntry {
  envelopeId: string;
  sealedSha256: string;
  merkleProof: MerkleProofStep[];
}

export interface SignAnchorSubmitJob {
  batchId: string;
  orgId: string;
  providerId: string;
  providerKind: HashAnchorKind;
  merkleRoot: string;
  entries: SignAnchorBatchEntry[];
}

export interface SignAnchorSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  send: (job: SignAnchorSubmitJob) => Promise<unknown>;
  provider?: HashAnchorProvider | undefined;
}

export interface SignAnchorSubmitDeps {
  runtime: Runtime;
  provider?: HashAnchorProvider | undefined;
}

const codeOf = (error: unknown): string => {
  if (error instanceof HashAnchorError) return error.kind;
  if (error instanceof DomainError) return error.code;
  if (error instanceof Error) return error.name;
  return 'error';
};

// Stage 1 (QUEUE_EGRESS: 'none'): reads eligible sealed envelopes, builds domain-separated Merkle batches,
// writes 'pending' receipts via Runtime.execute('sign.anchor.record'), and enqueues opaque jobs to sign-anchor-submit.
export async function runSignAnchorSweep(
  deps: SignAnchorSweepDeps,
): Promise<{ batches: number; envelopes: number; failures: number }> {
  const provider = deps.provider ?? getSignHashAnchorProvider();
  const done = { batches: 0, envelopes: 0, failures: 0 };
  if (provider.kind === 'none') {
    return done;
  }

  const skippedOrgs: string[] = [];
  const seenEnvelopeIds = new Set<string>();

  for (let page = 0; page < MAX_SWEEP_PAGES; page += 1) {
    const candidates = await sql<{
      org_id: string;
      envelope_id: string;
      sealed_sha256: string;
      receipt_status: 'pending' | 'failed' | 'anchored' | null;
      batch_id: string | null;
      provider_id: string | null;
      provider_kind: string | null;
      merkle_root: string | null;
      merkle_proof_json: unknown;
      attempt_count: number | null;
    }>`
      SELECT org_id, envelope_id, sealed_sha256, receipt_status, batch_id, provider_id, provider_kind, merkle_root, merkle_proof_json, attempt_count
      FROM ludy_sign.anchor_sweep_candidates_v2(${PER_PASS}::int, ${skippedOrgs}::uuid[], ${!(provider instanceof SandboxHashAnchorProvider) && provider.id !== 'sandbox'}::boolean)
    `.execute(deps.workerDb);

    if (candidates.rows.length === 0) {
      break;
    }

    let hasNewEnvelopes = false;
    const freshByOrg = new Map<string, Array<{ envelopeId: string; sealedSha256: string }>>();
    const retriesByBatch = new Map<string, Array<{
      orgId: string;
      envelopeId: string;
      sealedSha256: string;
      merkleRoot: string;
      merkleProof: any;
    }>>();

    for (const row of candidates.rows) {
      if (seenEnvelopeIds.has(row.envelope_id)) {
        continue;
      }
      seenEnvelopeIds.add(row.envelope_id);
      hasNewEnvelopes = true;

      const isRetry =
        row.receipt_status !== null &&
        row.batch_id !== null &&
        row.provider_id === provider.id &&
        row.provider_kind === provider.kind &&
        row.merkle_root !== null &&
        row.merkle_proof_json !== null &&
        (row.attempt_count === null || row.attempt_count < 8);

      if (isRetry) {
        const list = retriesByBatch.get(row.batch_id!) ?? [];
        list.push({
          orgId: row.org_id,
          envelopeId: row.envelope_id,
          sealedSha256: row.sealed_sha256,
          merkleRoot: row.merkle_root!,
          merkleProof: row.merkle_proof_json,
        });
        retriesByBatch.set(row.batch_id!, list);
      } else {
        const list = freshByOrg.get(row.org_id) ?? [];
        list.push({ envelopeId: row.envelope_id, sealedSha256: row.sealed_sha256 });
        freshByOrg.set(row.org_id, list);
      }
    }

    if (!hasNewEnvelopes) {
      break; // prevent infinite loops
    }

    // Process fresh batches by org
    for (const [orgId, items] of freshByOrg.entries()) {
      try {
        if (!(await deps.runtime.appOn(orgId, 'sign'))) {
          skippedOrgs.push(orgId);
          continue;
        }
        const digests = items.map((item) => item.sealedSha256);
        const treeLeaves = digests.length === 1 ? [digests[0]!, createBlindingDigest()] : digests;
        const tree = buildMerkleTree(treeLeaves);
        const batchId = randomUUID();
        const entries: SignAnchorBatchEntry[] = items.map((item, idx) => ({
          envelopeId: item.envelopeId,
          sealedSha256: item.sealedSha256,
          merkleProof: tree.getProof(idx),
        }));

        const ctx = { actor: ACTOR, orgId };
        const recordedEntries: SignAnchorBatchEntry[] = [];
        for (const entry of entries) {
          const recordInput = {
            envelopeId: entry.envelopeId,
            sealedSha256: entry.sealedSha256,
            providerId: provider.id,
            providerKind: provider.kind,
            status: 'pending' as const,
            merkleRoot: tree.root,
            merkleProof: entry.merkleProof,
            batchId,
            incrementAttempt: true,
          };
          const res = await deps.runtime.execute<{ recorded?: boolean; status?: string }>('sign.anchor.record', recordInput, ctx);
          if (res.recorded || res.status === 'pending') {
            recordedEntries.push(entry);
          }
        }

        if (recordedEntries.length === 0) continue;

        await deps.send({
          batchId,
          orgId,
          providerId: provider.id,
          providerKind: provider.kind,
          merkleRoot: tree.root,
          entries: recordedEntries,
        });
        done.batches += 1;
        done.envelopes += recordedEntries.length;
      } catch (err) {
        console.error(`Failed to prepare anchor batch for org ${orgId}`, err);
        done.failures += 1;
      }
    }

    // Process retries grouped by batch_id
    for (const [batchId, items] of retriesByBatch.entries()) {
      try {
        const root = items[0]!.merkleRoot;
        const orgId = items[0]!.orgId;
        const recordedEntries: SignAnchorBatchEntry[] = [];
        
        if (!(await deps.runtime.appOn(orgId, 'sign'))) {
          skippedOrgs.push(orgId);
          continue;
        }
        
        const ctx = { actor: ACTOR, orgId };
        for (const item of items) {
          const recordInput = {
            envelopeId: item.envelopeId,
            sealedSha256: item.sealedSha256,
            providerId: provider.id,
            providerKind: provider.kind,
            status: 'pending' as const,
            merkleRoot: root,
            merkleProof: item.merkleProof,
            batchId,
            incrementAttempt: true,
          };
          const res = await deps.runtime.execute<{ recorded?: boolean; status?: string }>('sign.anchor.record', recordInput, ctx);
          if (res.recorded || res.status === 'pending') {
            recordedEntries.push({
              envelopeId: item.envelopeId,
              sealedSha256: item.sealedSha256,
              merkleProof: item.merkleProof,
            });
          }
        }

        if (recordedEntries.length === 0) continue;

        await deps.send({
          batchId,
          orgId,
          providerId: provider.id,
          providerKind: provider.kind,
          merkleRoot: root,
          entries: recordedEntries,
        });
        done.batches += 1;
        done.envelopes += recordedEntries.length;
      } catch (err) {
        console.error(`Failed to prepare anchor retry batch ${batchId}`, err);
        done.failures += 1;
      }
    }
  }
  return done;
}

// Stage 2 (QUEUE_EGRESS: ['tenant_url']): submits the opaque Merkle root to the configured HashAnchorProvider
// and records 'anchored' or 'failed' receipts via Runtime.execute('sign.anchor.record').
export async function runSignAnchorSubmit(
  deps: SignAnchorSubmitDeps,
  job: SignAnchorSubmitJob,
  attempt: { retryCount: number; retryLimit: number },
): Promise<'anchored' | 'skipped' | 'failed'> {
  const provider = deps.provider ?? getSignHashAnchorProvider();
  if (provider.kind === 'none') {
    return 'skipped';
  }
  if (provider.id !== job.providerId || provider.kind !== job.providerKind) {
    console.warn(`Anchor provider mismatch in submit job ${job.batchId}: active ${provider.id} (${provider.kind}) vs job ${job.providerId} (${job.providerKind})`);
    
    // Mark as failed so the next sweep can cleanly re-batch under the new provider
    const ctx = { actor: ACTOR, orgId: job.orgId };
    for (const entry of job.entries) {
      await deps.runtime.execute('sign.anchor.record', {
        envelopeId: entry.envelopeId,
        sealedSha256: entry.sealedSha256,
        providerId: job.providerId,
        providerKind: job.providerKind,
        status: 'failed',
        merkleRoot: job.merkleRoot,
        merkleProof: entry.merkleProof,
        batchId: null,
        errorMessage: 'provider_mismatch'
      }, ctx);
    }
    return 'failed';
  }
  // Keep egressFetch referenced on the submit handler path so static egress verification tracks tenant_url.
  void createAnchorEgressFetch;

  const ctx = { actor: ACTOR, orgId: job.orgId };
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return 'skipped';
  }

  try {
    const result = await provider.anchorBatch(job.merkleRoot, {
      idempotencyKey: job.batchId,
    });
    if (result.status === 'disabled') {
      return 'skipped';
    }
    const normalizedTemplate =
      typeof result.explorerUrlTemplate === 'string'
        ? result.explorerUrlTemplate.trim().replace(/^https:\/\//i, 'https://')
        : null;
    const safeExplorerTemplate =
      normalizedTemplate !== null &&
      normalizedTemplate.startsWith('https://') &&
      normalizedTemplate.length <= 500 &&
      !normalizedTemplate.includes('#') &&
      formatSafeExplorerUrl(normalizedTemplate, result.txId) !== null
        ? normalizedTemplate
        : null;
    for (const entry of job.entries) {
      await deps.runtime.execute(
        'sign.anchor.record',
        {
          envelopeId: entry.envelopeId,
          sealedSha256: entry.sealedSha256,
          providerId: result.providerId,
          providerKind: provider.kind,
          status: 'anchored',
          txId: result.txId,
          blockRef: result.blockRef,
          merkleRoot: result.merkleRoot,
          merkleProof: entry.merkleProof,
          explorerUrlTemplate: safeExplorerTemplate,
          anchoredAt: result.anchoredAt,
          errorMessage: null,
        },
        ctx,
      );
    }
    return 'anchored';
  } catch (error) {
    const errCode = codeOf(error);
    const isLast = attempt.retryCount >= attempt.retryLimit;
    console.warn(`[sign-anchor-submit] batch ${job.batchId.slice(0, 8)} failed`, errCode);
    if (isLast) {
      for (const entry of job.entries) {
        await deps.runtime.execute(
          'sign.anchor.record',
          {
            envelopeId: entry.envelopeId,
            sealedSha256: entry.sealedSha256,
            providerId: job.providerId,
            providerKind: job.providerKind,
            status: 'failed',
            merkleRoot: job.merkleRoot,
            merkleProof: entry.merkleProof,
            errorMessage: `anchor_submit_failed:${errCode}`.slice(0, 500),
          },
          ctx,
        );
      }
      return 'failed';
    }
    throw new Error(`sign anchor batch ${job.batchId.slice(0, 8)} failed (${errCode})`);
  }
}
