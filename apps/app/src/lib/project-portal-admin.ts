// SPDX-License-Identifier: AGPL-3.0-only
// Internal admin Client Portal cross-org, cache-epoch mutation guards, and document-request helpers
// (#9787, #9331, #9364, #10330).
// Kept separate from project-portal.ts so unauthenticated public routes (/-/portal/*, /-/intake/*)
// never pull authenticated workspace RPC or auth client chunks.
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { triggerBlobDownload } from './attachments.ts';
import { getCacheEpoch } from './cache-epoch.ts';
import { apiErrorFromResponse } from './errors.ts';
import * as httpFetchMod from './http-fetch.ts';
import { captureCurrentOrg, isSameOrgContext } from './project-optimistic.ts';

export interface PortalOrgEpochContext {
  originOrg: string | null;
  originEpoch: number;
}

export function capturePortalOrgEpochContext(qc: QueryClient): PortalOrgEpochContext {
  return {
    originOrg: captureCurrentOrg(),
    originEpoch: getCacheEpoch(qc),
  };
}

export function isSamePortalOrgEpochContext(
  qc: QueryClient,
  ctx: PortalOrgEpochContext | undefined,
): boolean {
  if (!ctx) return true;
  return isSameOrgContext(ctx.originOrg) && getCacheEpoch(qc) === ctx.originEpoch;
}

export function invalidateProjectPortalQueries(
  qc: QueryClient,
  queryKeys: readonly QueryKey[],
  ctx: PortalOrgEpochContext | undefined,
): boolean {
  if (!isSamePortalOrgEpochContext(qc, ctx)) return false;
  for (const queryKey of queryKeys) {
    void qc.invalidateQueries({ queryKey });
  }
  return true;
}

export function portalDocumentRequestDownloadPath(requestId: string): string {
  return `/api/projects/portal/document-requests/${encodeURIComponent(requestId)}/download`;
}

export type PortalDocRequestDownloadResult =
  | { kind: 'ok'; filename: string }
  | { kind: 'stale' };

/**
 * Downloads an uploaded client document as a browser attachment via the authenticated S1 endpoint
 * GET /api/projects/portal/document-requests/:id/download with explicit orgSlug header forwarding.
 * Checks stale org/epoch/selection guard before triggering the local save.
 */
export async function downloadPortalDocumentRequest(input: {
  requestId: string;
  filename: string;
  orgSlug?: string | undefined;
  doApiFetch?: ((path: string, init?: RequestInit & { orgSlug?: string }) => Promise<Response>) | undefined;
  onDownloadBlob?: ((blob: Blob, filename: string) => void) | undefined;
  shouldSave?: (() => boolean) | undefined;
}): Promise<PortalDocRequestDownloadResult> {
  const fetchImpl = input.doApiFetch ?? httpFetchMod.apiFetch;
  const saveImpl = input.onDownloadBlob ?? triggerBlobDownload;
  const path = portalDocumentRequestDownloadPath(input.requestId);
  const res = await fetchImpl(path, {
    method: 'GET',
    ...(input.orgSlug ? { orgSlug: input.orgSlug } : {}),
  });
  if (!res.ok) {
    throw await apiErrorFromResponse(res);
  }
  const blob = await res.blob();
  if (input.shouldSave && !input.shouldSave()) {
    return { kind: 'stale' };
  }
  const safeName = input.filename.trim() || 'document';
  saveImpl(blob, safeName);
  return { kind: 'ok', filename: safeName };
}
