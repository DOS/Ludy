// SPDX-License-Identifier: AGPL-3.0-only
// The oRPC client of the kernel, built the same way for the web app and the mobile app (issue #4880). The caller says where
// the API is and which headers each request carries (the bearer token and the org); nothing here reads storage, a cookie or
// a global, and no token is kept: `headers` is asked for on every request, so a refreshed token is used at once.
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { ORG_HEADER, type contract } from '@ludy/kernel-contract';

export type LudyClient = ContractRouterClient<typeof contract>;

export interface LudyClientOptions {
  // The API's origin without a trailing slash: `https://api.example.com`, or '' for the page's own origin (the web app).
  origin: string;
  headers: () => Promise<Record<string, string>> | Record<string, string>;
  fetch?: (request: Request, init?: RequestInit) => Promise<Response>;
}

// The request headers for the kernel. `org` is null for org-less calls (the user's own sign-out revoke is one, so an org
// that refuses this session cannot swallow it: the kernel picks an org that can run it, or none).
export function requestHeaders(token: string | null, org: string | null): Record<string, string> {
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(org ? { [ORG_HEADER]: org } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The kernel's `/api/*` middleware (authentication, allowlist checks, extension-scope checks, rate limits, 404s) runs
// before oRPC and answers with plain JSON `{ code, message }` instead of oRPC's `{ json: { defined, code, status,
// message, data } }` wire envelope. Without adapting those non-2xx responses, `@orpc/client` discards `body.code` and
// collapses them by HTTP status alone (e.g. 403 `ACCOUNT_NOT_ALLOWED` becomes generic `FORBIDDEN`, #13412).
export async function adaptKernelProblemResponse(response: Response): Promise<Response> {
  if (response.status < 400 || response.status > 599) return response;
  const contentType = response.headers.get('content-type') ?? '';
  if (!/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType)) return response;
  const body: unknown = await response.clone().json().catch(() => null);
  if (!isPlainObject(body)) return response;
  // Already an oRPC wire response (`{ json: ... }`): leave untouched so oRPC decodes it normally.
  if ('json' in body) return response;
  const code = body['code'];
  if (typeof code !== 'string' || code === '') return response;
  const payload: Record<string, unknown> = {
    defined: false,
    code,
    status: response.status,
    message: typeof body['message'] === 'string' ? body['message'] : '',
  };
  if (body['data'] !== undefined) payload['data'] = body['data'];
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.set('content-type', 'application/json; charset=utf-8');
  void response.body?.cancel().catch(() => {});
  return new Response(JSON.stringify({ json: payload }), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createLudyClient(options: LudyClientOptions): LudyClient {
  const fetchImpl = options.fetch ?? ((request: Request, init?: RequestInit) => globalThis.fetch(request, init));
  return createORPCClient(
    new RPCLink({
      url: `${options.origin}/api/rpc`,
      headers: options.headers,
      fetch: async (request, init) => {
        const requestInit: RequestInit = init.redirect !== undefined ? { redirect: init.redirect } : {};
        return adaptKernelProblemResponse(await fetchImpl(request, requestInit));
      },
    }),
  );
}
