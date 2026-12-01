// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own marketplace partner app (#5491, owner decision 2026-11-21 on #2523): the deployment holds ONE app per platform (its key and secret come from the environment), the seller only presses Authorize.
//
// WHERE THE APP LIVES. The deployment's key and secret are read from the environment (config.ts) and are never in the repository, a browser, a tenant row, an answer or a log. A connection that runs on the
// deployment's app seals a secret with NO app secret in it: `{"app":"partner","<public field>":"<public id>", ...tokens}`. The public id is the one the platform's consent page names (Lazada: the app key); it is
// kept beside the tokens only to tell, later, that the app has not been swapped.
//
// ONE RESOLVING LAYER. Every adapter, token module, signer and refresher already takes the connection's secret as a string and reads the app's key and secret from it. So instead of changing them, this file wraps
// what takes a secret (the provider's calls and the refresher):
//   - `resolvePartnerSecret` fills the deployment's fields into a partner secret, after checking the stored public id is the deployment's current one (tokens issued to app A are never sent signed as app B);
//     a secret with no `app` field is an own-app connection and passes through untouched, so both kinds live on one deployment;
//   - `sealablePartnerSecret` is applied to everything the wrapped call returns to be sealed (the authorize grant, the refresh result): it strips every field the deployment filled in and puts the partner mark
//     back, so the deployment's secret can never reach tenant data.
// Only the worker opens a connection's secret (ADR-0025), and only the worker reaches these wrappers' calls; the API only seals `partnerConnectSecret(...)` (a mark and a public id) at connect.
import type { Refresher } from '@ludy/channel';
import { MarketplaceProviderError, type MarketplaceAuthorizeResult, type MarketplaceAuthorizeReturned, type MarketplaceProvider } from '@ludy/mod-finance';

// The deployment's app for one platform. `publicField`: the field of the connection's secret that names the app on the consent page (Lazada `appKey`, TikTok Shop `serviceId`, Shopee `partnerId`); `publicId`:
// its value, also kept in the clear beside the connection (`app_key`); `fill`: every field of the secret the deployment supplies (the public id included, as the adapters read it from the secret).
export interface PartnerApp {
  readonly publicField: 'appKey' | 'serviceId' | 'partnerId';
  readonly publicId: string;
  readonly fill: Readonly<Record<string, string>>;
}

export const PARTNER_APP_MARK = 'partner';

// Why a secret could not be resolved. `BAD_SECRET`: not a partner secret this code wrote (a field it never holds, a wrong mark); `APP_CHANGED`: the stored public id is not the deployment's current one.
export type PartnerSecretProblem = 'BAD_SECRET' | 'APP_CHANGED';

type Resolved = { secret: string; partner: boolean } | { problem: PartnerSecretProblem };

function parseObject(secret: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(secret);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What the API seals at connect for a partner connection: the mark and the public id, nothing else. */
export function partnerConnectSecret(app: Pick<PartnerApp, 'publicField' | 'publicId'>): string {
  return JSON.stringify({ app: PARTNER_APP_MARK, [app.publicField]: app.publicId });
}

export function resolvePartnerSecret(secret: string, app: PartnerApp): Resolved {
  const parsed = parseObject(secret);
  // Not an object (or no mark): an own-app connection, which the adapter reads (and refuses, if malformed) as it always did.
  if (!parsed || !Object.hasOwn(parsed, 'app')) return { secret, partner: false };
  if (parsed.app !== PARTNER_APP_MARK) return { problem: 'BAD_SECRET' };
  // A partner secret never holds a field the deployment fills in, except the public id: one that does was not written by this code.
  const rest: Record<string, unknown> = { ...parsed };
  delete rest.app;
  for (const name of Object.keys(app.fill)) if (name !== app.publicField && Object.hasOwn(rest, name)) return { problem: 'BAD_SECRET' };
  if (typeof rest[app.publicField] !== 'string') return { problem: 'BAD_SECRET' };
  if (rest[app.publicField] !== app.publicId) return { problem: 'APP_CHANGED' };
  return { secret: JSON.stringify({ ...rest, ...app.fill }), partner: true };
}

/** A secret a wrapped call returned, as it may be sealed for a partner connection: the deployment's fields stripped, the mark and the public id back. Null when it is not an object (nothing is sealed). */
export function sealablePartnerSecret(secret: string, app: PartnerApp): string | null {
  const parsed = parseObject(secret);
  if (!parsed) return null;
  const rest: Record<string, unknown> = { ...parsed };
  for (const name of Object.keys(app.fill)) delete rest[name];
  return JSON.stringify({ ...rest, app: PARTNER_APP_MARK, [app.publicField]: app.publicId });
}

// A partner secret that cannot be resolved reads as a refused login on screen and in the poll (the problem's word is in the result of the calls that return one, never the secret).
const refuse = (): never => {
  throw new MarketplaceProviderError('credentials');
};

/** The provider, running on the deployment's app: no key fields to type, the app's public id offered, and every call that takes a secret resolves a partner secret first. */
export function withPartnerApp(provider: MarketplaceProvider, app: PartnerApp): MarketplaceProvider {
  const resolve = (secret: string): string => {
    const resolved = resolvePartnerSecret(secret, app);
    return 'problem' in resolved ? refuse() : resolved.secret;
  };
  const wrapped: MarketplaceProvider = {
    ...provider,
    connectFields: [],
    partnerApp: { publicId: app.publicId },
    async testConnection(secret) {
      const resolved = resolvePartnerSecret(secret, app);
      if ('problem' in resolved) return 'wrong_credentials';
      return provider.testConnection(resolved.secret);
    },
    // Async, so a secret that cannot be resolved is a rejected call (a MarketplaceProviderError), as every adapter's own refusal is.
    async listOrders(secret, platform, since) {
      return provider.listOrders(resolve(secret), platform, since);
    },
    async orderFinance(secret, orderNo) {
      return provider.orderFinance(resolve(secret), orderNo);
    },
    async listStock(secret) {
      return provider.listStock(resolve(secret));
    },
  };
  const listIncome = provider.listIncome;
  if (listIncome) {
    wrapped.listIncome = async (secret, platform, since, options) => listIncome.call(provider, resolve(secret), platform, since, options);
  }
  const authorize = provider.authorize;
  if (authorize) {
    wrapped.authorize = async (secret, code, returned?: MarketplaceAuthorizeReturned): Promise<MarketplaceAuthorizeResult> => {
      const resolved = resolvePartnerSecret(secret, app);
      if ('problem' in resolved) return { failed: resolved.problem };
      // What the return carried besides the code (Shopee's shop id, #5491 slice 3) goes through untouched; an adapter that needs only the code ignores it.
      const result = returned ? await authorize.call(provider, resolved.secret, code, returned) : await authorize.call(provider, resolved.secret, code);
      if (!resolved.partner || !('granted' in result)) return result;
      // The trade's new secret carries the deployment's key and secret (the token module composes it from what it was given): they are stripped before anything is sealed.
      const sealable = sealablePartnerSecret(result.granted.secret, app);
      return sealable === null ? { failed: 'BAD_ANSWER' } : { granted: { ...result.granted, secret: sealable } };
    };
  }
  return wrapped;
}

/** The refresher of a platform's tokens, running on the deployment's app: the same resolve before the call and the same strip after it. */
export function partnerAppRefresher(refresher: Refresher, app: PartnerApp): Refresher {
  return {
    provider: refresher.provider,
    ...(refresher.horizonSeconds === undefined ? {} : { horizonSeconds: refresher.horizonSeconds }),
    async refresh(secret) {
      const resolved = resolvePartnerSecret(secret, app);
      if ('problem' in resolved) return { refused: resolved.problem };
      const result = await refresher.refresh(resolved.secret);
      if (!resolved.partner || !('secret' in result)) return result;
      const sealable = sealablePartnerSecret(result.secret, app);
      return sealable === null ? { failed: 'BAD_ANSWER' } : { ...result, secret: sealable };
    },
  };
}
