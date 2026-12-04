// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated fetch wrapper and current-org state shared cleanly without bundling @ludy/client / zod schemas.
import { apiUrl } from './api-base.ts';
import { accessToken } from './auth.ts';
import { apiErrorFromResponse } from './errors.ts';
import { requestHeaders } from './org-access.ts';

let currentOrg: string | null = null;

export function setCurrentOrg(slug: string | null): void {
  currentOrg = slug;
}

export function getCurrentOrg(): string | null {
  return currentOrg;
}

export async function orgHeaders(orgSlug: string | null = currentOrg): Promise<Record<string, string>> {
  return requestHeaders(await accessToken(), orgSlug);
}

// Authenticated fetch for non-RPC endpoints (files, attachments, export). A refusal throws ApiError with the kernel's
// code and HTTP status so MFA_REQUIRED and revoked sessions are recognized consistently.
export async function apiFetch(
  path: string,
  init: RequestInit & { orgSlug?: string | null } = {},
): Promise<Response> {
  const { orgSlug, ...rest } = init;
  const resolvedOrg = orgSlug === undefined ? currentOrg : orgSlug;
  const response = await fetch(apiUrl(path), {
    ...rest,
    headers: { ...(await orgHeaders(resolvedOrg)), ...(rest.headers as Record<string, string> | undefined) },
  });
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response;
}
