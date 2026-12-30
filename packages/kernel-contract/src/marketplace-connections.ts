// SPDX-License-Identifier: AGPL-3.0-only
// An org's connection to a marketplace (#2519, ADR-0045 point 7, plan stock-and-marketplaces.md section 8.7): what the Tích hợp card shows and what its commands take. The credential
// is sealed in the kernel and never in an answer, a log or an audit row; nothing here carries a buyer's data or a platform's own text, only ids, states and counts.
import { z } from 'zod';
import { zMarketplacePlatform } from './marketplace.ts';
import { zId } from './schemas.ts';

// What a connection test answers and how a poll ended: states, never the platform's own text. The same lists the port, the database's CHECKs and @ludy/db keep.
export const MARKETPLACE_CONNECTION_STATES = ['works', 'wrong_credentials', 'api_not_enabled', 'ip_not_allowed', 'unreachable'] as const;
export const MARKETPLACE_POLL_STATE_KEYS = ['ok', 'unreachable', 'credentials', 'rate_limited', 'too_large', 'not_recognized'] as const;
// `shop_changed`: the seller who authorized is not the seller this connection was authorized for (#4285): nothing was replaced, and a different seller needs a new connection.
export const MARKETPLACE_AUTHORIZE_STATE_KEYS = ['pending', 'authorized', 'refused', 'failed', 'shop_changed'] as const;
export const zMarketplaceAuthorizeState = z.enum(MARKETPLACE_AUTHORIZE_STATE_KEYS);
export type MarketplaceAuthorizeState = z.infer<typeof zMarketplaceAuthorizeState>;
export const zMarketplaceConnectionState = z.enum(MARKETPLACE_CONNECTION_STATES);
export const zMarketplacePollState = z.enum(MARKETPLACE_POLL_STATE_KEYS);
export type MarketplaceConnectionState = z.infer<typeof zMarketplaceConnectionState>;
export type MarketplacePollState = z.infer<typeof zMarketplacePollState>;

// An adapter this deployment offers: its id, whether it is the offline one (no host, nothing sent), the fields its connect form asks for (their names) and the platforms it serves. `push`: this deployment can give the
// seller a push address for it (the adapter takes pushes, it is not the offline one, the API's public URL is set and a credential broker runs), so the connection card shows the push address only then (#4348).
// `partnerApp` (#5491): this deployment runs the platform on Ludy's own partner app, so the connect form asks for no key (the seller only presses Authorize) and the connection card says the orders are read every 15 minutes
// (no push address for these connections yet). Absent on a deployment where the seller brings their own app.
export const zMarketplaceAdapterInfo = z.object({ id: z.string(), offline: z.boolean(), push: z.boolean(), connectFields: z.array(z.string()), partnerApp: z.boolean().optional(), platforms: z.array(zMarketplacePlatform) });
export type MarketplaceAdapterInfo = z.infer<typeof zMarketplaceAdapterInfo>;

// Every platform Ludy reads, whether an adapter serves it on this deployment or not. `adapter: false` means the org brings the platform's report as a file (the screen says "nhập file báo cáo").
export const zMarketplacePlatformInfo = z.object({ platform: zMarketplacePlatform, adapter: z.boolean(), adapters: z.array(z.string()) });
export type MarketplacePlatformInfo = z.infer<typeof zMarketplacePlatformInfo>;

export const zMarketplaceProviders = z.object({ adapters: z.array(zMarketplaceAdapterInfo), platforms: z.array(zMarketplacePlatformInfo) });
export type MarketplaceProviders = z.infer<typeof zMarketplaceProviders>;

export const zMarketplaceConnection = z.object({
  id: zId,
  // The channel connection that holds the sealed credential. The credential itself is never in any answer.
  connectionId: zId,
  legalEntityId: zId,
  // The adapter's channel provider id (`marketplace_sandbox`).
  provider: z.string(),
  platform: zMarketplacePlatform,
  displayName: z.string(),
  status: z.enum(['active', 'expired', 'revoked', 'error']),
  lastTestState: zMarketplaceConnectionState.nullable(),
  lastTestedAt: z.iso.datetime({ offset: true }).nullable(),
  lastPolledAt: z.iso.datetime({ offset: true }).nullable(),
  lastPollState: zMarketplacePollState.nullable(),
  lastIncomePolledAt: z.iso.datetime({ offset: true }).nullable().optional(),
  lastIncomePollState: zMarketplacePollState.nullable().optional(),
  // The orders waiting in the Inbox for a member to confirm or reject, counted from the staged files this connection's polls ingested.
  ordersWaiting: z.number().int().nonnegative(),
  // Where the seller's authorization stands (#4238): a code is waiting for the worker, it worked, Lazada refused the code, or the exchange failed. Null: never started.
  authorizeState: zMarketplaceAuthorizeState.nullable(),
  // When the refresh token ends (a date, never a token): after it the seller authorizes again. Null until an authorization worked.
  reauthorizeBy: z.iso.datetime({ offset: true }).nullable(),
  // Last sanitized refresh failure code, consecutive failure count, and next retry timestamp when in backoff (#4251).
  refreshError: z.string().nullable().optional(),
  refreshFailures: z.number().int().nonnegative().optional(),
  refreshNextAt: z.iso.datetime({ offset: true }).nullable().optional(),
  // The public id of the app the connection runs on, kept in the clear beside the sealed secret (Lazada's App Key, TikTok Shop's Service ID, Shopee's Partner ID); never a secret.
  appKey: z.string().nullable().optional(),
  // True when the connection's public id is the deployment's own partner app (#5491): the API compares the id kept in the clear, the same comparison that picks the consent address, so the card draws the same flow the server
  // starts (for Shopee, no key retyped in the browser). A connection the seller made with their own app keeps its own flow.
  partnerApp: z.boolean().optional(),
  // WORDING only (#5500): the connection was made on Ludy's own partner app (the `partner_app` column the connect command wrote) and its public id is no longer the deployment's current one, or the deployment dropped its
  // partner app. A partner seller has no key to fix, so the card tells them to disconnect and connect again. Never from a secret.
  partnerAppChanged: z.boolean().optional(),
  // Whether polled marketplace_orders reports linked to this connection may auto-confirm after the org has >= 1 prior human-confirmed import for this platform (#2802). Off by default.
  autoConfirm: z.boolean(),
  // Whether this org already has at least one prior human-confirmed marketplace_orders import for this connection's platform (#2802).
  platformConfirmed: z.boolean().optional(),
});
export type MarketplaceConnection = z.infer<typeof zMarketplaceConnection>;

export const zMarketplaceAutoConfirmSet = z.strictObject({ id: zId, autoConfirm: z.boolean() });
export type MarketplaceAutoConfirmSet = z.infer<typeof zMarketplaceAutoConfirmSet>;
export const zMarketplaceAutoConfirmResult = z.strictObject({ id: zId, autoConfirm: z.boolean() });
export type MarketplaceAutoConfirmResult = z.infer<typeof zMarketplaceAutoConfirmResult>;

// The names are the adapter's; each value is a secret the org typed once, sealed at the edge and never shown back. The offline adapter has none.
export const zMarketplaceConnectFields = z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/), z.string().min(1).max(500)).refine((fields) => Object.keys(fields).length <= 10);
export const zMarketplaceConnect = z.strictObject({
  adapter: z.string().regex(/^[a-z][a-z0-9_]{0,21}$/),
  platform: zMarketplacePlatform,
  // Left out, the org's default entity.
  legalEntityId: zId.nullable(),
  fields: zMarketplaceConnectFields,
});
export type MarketplaceConnect = z.infer<typeof zMarketplaceConnect>;

// Stateless pre-save probe for an unsaved marketplace draft connection (#8836, PROBE-2): strict object, fixed provider hosts only, zero DB writes.
export const zMarketplaceTestDraft = z.strictObject({
  adapter: z.string().regex(/^[a-z][a-z0-9_]{0,21}$/),
  platform: zMarketplacePlatform,
  legalEntityId: zId.nullable(),
  fields: zMarketplaceConnectFields,
});
export type MarketplaceTestDraft = z.infer<typeof zMarketplaceTestDraft>;

// The command that records a connection test: a state, nothing else.
export const zMarketplaceConnectionRecordTest = z.strictObject({ id: zId, state: zMarketplaceConnectionState });
export const zMarketplaceConnectionTested = z.object({ state: zMarketplaceConnectionState });
export type MarketplaceConnectionTested = z.infer<typeof zMarketplaceConnectionTested>;
// What the test button gets back: the state at once for the offline adapter (tested at the API), or `queued` for an adapter that reaches the platform (the worker tests it and records the state, which the list shows).
export const zMarketplaceConnectionTestAnswer = z.union([zMarketplaceConnectionTested, z.strictObject({ queued: z.literal(true) })]);
export type MarketplaceConnectionTestAnswer = z.infer<typeof zMarketplaceConnectionTestAnswer>;

// The command the poll files a page of orders with (#4250, step 2 of the link table of #2840 point 3): the file of the page, as the same intake as an upload takes it, and the connection that polled it. The
// entity and the source are the connection's and fixed, never the caller's: the command reads the entity from the connection row and the file is always an upload of text/csv.
export const zMarketplaceIngestPage = z.strictObject({
  marketplaceConnectionId: zId,
  filename: z.string().min(1).max(255),
  contentType: z.literal('text/csv'),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1).max(500),
  // The content generation the store answered (the intake checks its form).
  generation: z.string().min(1).max(200),
});
export type MarketplaceIngestPage = z.infer<typeof zMarketplaceIngestPage>;
export interface MarketplacePageIngested {
  fileId: string;
  duplicate: boolean;
}

// The command that records a poll: the cursor the next poll resumes from (moved only after the page was ingested) and how it ended. What waits in the Inbox is counted when the list is read.
export const zMarketplaceConnectionRecordPoll = z.strictObject({
  id: zId,
  // Which leg this record belongs to; omitted defaults to the orders leg so existing callers stay unchanged.
  leg: z.enum(['orders', 'income']).optional(),
  state: zMarketplacePollState,
  // Left out, the cursor stays where it was (a failed poll never moves it).
  cursor: z.string().min(1).max(200).nullable().optional(),
});

const zMarketplaceSellerRef = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

// The seller's authorization of a connection (#4238): a state the API makes (random, only its hash is stored), the one-time code the callback brings (sealed at the API edge) and what the worker records.
export const zMarketplaceStateHash = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const zMarketplaceAuthorizeBegin = z.strictObject({ id: zId, stateHash: zMarketplaceStateHash });
export const zMarketplaceAuthorizeBegun = z.object({
  appKey: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
  previousStateHash: z.string().nullable().optional(),
});
export type MarketplaceAuthorizeBegun = z.infer<typeof zMarketplaceAuthorizeBegun>;
export const zMarketplaceAuthorizeLookup = z.strictObject({ stateHash: zMarketplaceStateHash });
export const zMarketplaceAuthorizeFinish = z.strictObject({ stateHash: zMarketplaceStateHash, codeKeyId: z.string().min(1).max(64), codeEnvelope: z.string().min(1).max(8000) });
// `codeDigest` names the code the outcome is for (the SHA-256 of its sealed envelope, as authorize_target gave it): an outcome for a code that was replaced meanwhile is not recorded.
export const zMarketplaceAuthorizeRecord = z.strictObject({ id: zId, codeDigest: z.string().regex(/^[0-9a-f]{64}$/), outcome: z.enum(['refused', 'failed']) });
// A good exchange is recorded together with the new credential, in one command (one transaction): the worker's sealed secret replaces the connection's credential only if the connection was not touched since
// the worker read it (`ifVersion`, the channel connection's own version), and the same transaction marks the authorization done. `expiresAt` is the access token's end (the refresh sweep reads it).
export const zMarketplaceAuthorizeComplete = z.strictObject({
  id: zId,
  codeDigest: z.string().regex(/^[0-9a-f]{64}$/),
  ifVersion: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  reauthorizeBy: z.iso.datetime({ offset: true }).nullable(),
  credential: z.strictObject({ keyId: z.string().min(1).max(64), envelope: z.string().min(1).max(8000) }),
  // The platform's id of the seller who authorized (a short word the token answer carries; never a name or an e-mail), and the one the connection's previous secret named, if it did (the worker reads it from
  // the secret it opens: a connection authorized before the seller was kept has no stored one yet). The command compares them with the stored one; it never opens a secret.
  sellerRef: zMarketplaceSellerRef.nullable().optional(),
  priorSellerRef: zMarketplaceSellerRef.nullable().optional(),
  // Optional buyer-chat channel sync (#8186): when a TikTok Shop authorization grants customer-service scopes (`seller.cs.read`),
  // the worker seals the authorized secret under `provider = 'tiktok_shop'` so Hộp thư activates in the same transaction.
  chatSync: z
    .strictObject({
      provider: z.literal('tiktok_shop'),
      externalAccountId: z.string().min(1).max(200),
      displayName: z.string().min(1).max(200),
      scopes: z.array(z.string().min(1).max(120)).max(20),
      expiresAt: z.iso.datetime({ offset: true }).nullable(),
      credential: z.strictObject({ keyId: z.string().min(1).max(64), envelope: z.string().min(1).max(8000) }),
    })
    .optional(),
});

// The seller's browser, on its way out and back (#4238): the address of the platform's consent page, and what the platform returns the seller to the app with (the state it was given and the one-time code).
export const zMarketplaceAuthorizeStarted = z.object({
  authorizeUrl: z.url(),
  expiresAt: z.iso.datetime({ offset: true }),
  callbackOrigin: z.string().optional(),
});
export type MarketplaceAuthorizeStarted = z.infer<typeof zMarketplaceAuthorizeStarted>;
// `shopId` (#5491, slice 3): the shop id Shopee's return address carries, handed on with the code (sealed with it at the API edge, read by the worker alone). Optional: Lazada and TikTok Shop never send it and the
// adapters that do not need it ignore it. A shop id is a number, so anything else is refused here. The return shape itself is not confirmed by a live check (#2522).
export const zMarketplaceAuthorizeReturn = z.strictObject({ state: z.string().min(16).max(200), code: z.string().min(1).max(400), shopId: z.string().regex(/^[1-9]\d{0,14}$/).optional() });
export type MarketplaceAuthorizeReturn = z.infer<typeof zMarketplaceAuthorizeReturn>;

// The marketplaces whose platform pushes (webhooks) a seller's own app to Ludy (#4348, S3b of #4315): the adapters the push route (POST /api/marketplace/<adapter>/webhook/<hookKey>) and the worker's verifiers know.
export const MARKETPLACE_PUSH_ADAPTERS = ['tiktok_shop', 'shopee', 'lazada'] as const;
export const MARKETPLACE_HOOK_KEY_LENGTH = 22;

// The push address of one marketplace connection. `pushHookSet` makes the address or replaces it (the old one stops at once) and answers the address ONCE: it holds a key of 128 random bits, of which only the SHA-256
// is kept, and it is built on the server from the configured public URL, the same string the route signs for Shopee. `pushHook` is the status, never the address or the key.
export const zMarketplacePushHookSet = z.strictObject({ id: zId });
export type MarketplacePushHookSet = z.infer<typeof zMarketplacePushHookSet>;
export const zMarketplacePushHookCreated = z.strictObject({ adapter: z.enum(MARKETPLACE_PUSH_ADAPTERS), address: z.string().min(1).max(400), created: z.boolean() });
export type MarketplacePushHookCreated = z.infer<typeof zMarketplacePushHookCreated>;
export const zMarketplacePushHookStatus = z.strictObject({
  exists: z.boolean(),
  createdAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  // Pushes the worker refused in the current hour; ten stop the hook until its address is replaced.
  rejectedCount: z.number().int().min(0),
  stopped: z.boolean(),
});
export type MarketplacePushHookStatus = z.infer<typeof zMarketplacePushHookStatus>;

// The address a seller pastes into its platform app, and the address Shopee signs: the configured public URL of the API, the adapter and the key. One function, so the card of the owner shows the very string the route
// stores with a Shopee push (apps/kernel marketplace-push-hook.ts, #4347).
export const marketplaceHookAddress = (publicUrl: string, adapter: string, key: string): string => {
  // Trailing slashes are cut by a loop, not a regex: `/\/+$/` backtracks quadratically on a long run of slashes (CodeQL js/polynomial-redos).
  let end = publicUrl.length;
  while (end > 0 && publicUrl.charCodeAt(end - 1) === 0x2f) end -= 1;
  return `${publicUrl.slice(0, end)}/api/marketplace/${adapter}/webhook/${key}`;
};

// The ONE callback address of Ludy's own partner app for an adapter (#5491, slice 4): the same base without a key. Registered once on the platform's app; Shopee signs this exact string.
export const marketplaceAppHookAddress = (publicUrl: string, adapter: string): string => {
  let end = publicUrl.length;
  while (end > 0 && publicUrl.charCodeAt(end - 1) === 0x2f) end -= 1;
  return `${publicUrl.slice(0, end)}/api/marketplace/${adapter}/webhook`;
};

// Whether the API's configured public URL can carry a push address (#4348): an https URL with a host a platform can reach (not the localhost default, not a loopback address) and no query or fragment, which the address
// would swallow. Platforms call https only, and Shopee signs the exact string, so an address on any other URL would never get a genuine push; the card is then not offered.
export const marketplaceHookBaseUsable = (publicUrl: string | undefined): publicUrl is string => {
  try {
    const url = new URL(publicUrl ?? '');
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && host !== '' && host !== 'localhost' && !host.endsWith('.localhost') && !host.startsWith('127.') && host !== '[::1]' && url.search === '' && url.hash === '';
  } catch {
    return false;
  }
};

// Read-only Vietnamese SME POS Open API connections (KiotViet, Sapo, Haravan; Wave 39-5, Refs #13903).
// Metadata rides in existing ludy_kernel.channel_connection rows (provider: pos_kiotviet | pos_sapo | pos_haravan);
// credentials are sealed through the existing CredentialBroker and never returned in API responses or previews.
export const POS_PLATFORM_KEYS = ['kiotviet', 'sapo', 'haravan'] as const;
export const zPosPlatform = z.enum(POS_PLATFORM_KEYS);
export type PosPlatformKey = z.infer<typeof zPosPlatform>;

export const POS_PROVIDER_KEYS = ['pos_kiotviet', 'pos_sapo', 'pos_haravan'] as const;
export const zPosProvider = z.enum(POS_PROVIDER_KEYS);
export type PosProviderKey = z.infer<typeof zPosProvider>;

export const POS_TEST_STATE_KEYS = ['works', 'wrong_credentials', 'rate_limited', 'request_rejected', 'unreachable', 'invalid_response'] as const;
export const zPosTestState = z.enum(POS_TEST_STATE_KEYS);
export type PosTestState = z.infer<typeof zPosTestState>;

export const zPosConnectionSummary = z.object({
  id: zId,
  provider: zPosProvider,
  platform: zPosPlatform,
  displayName: z.string().min(1).max(200),
  externalAccountId: z.string().min(1).max(200),
  status: z.enum(['active', 'expired', 'revoked', 'error']),
  lastTestState: zPosTestState.nullable(),
  lastTestedAt: z.iso.datetime({ offset: true }).nullable(),
  lastSyncedAt: z.iso.datetime({ offset: true }).nullable(),
  lastOrderCount: z.number().int().nonnegative().nullable(),
  lastPreviewSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  readOnly: z.literal(true),
  autoPosted: z.literal(false),
});
export type PosConnectionSummary = z.infer<typeof zPosConnectionSummary>;

export const zPosDraftJournalLine = z.object({
  account: z.string().regex(/^\d{3,6}$/),
  debit: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  credit: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  memo: z.string().min(1).max(240),
});
export type PosDraftJournalLine = z.infer<typeof zPosDraftJournalLine>;

export const zPosReconciliationPreview = z.object({
  orgId: zId,
  platform: zPosPlatform,
  provider: zPosProvider,
  periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  sourceDocumentId: z.string().min(1).max(120),
  canonicalShopId: z.string().regex(/^\d+$/).max(64).optional(),
  status: z.literal('draft_proposal'),
  readOnly: z.literal(true),
  autoPosted: z.literal(false),
  inventoryMutated: z.literal(false),
  posWritesPerformed: z.literal(0),
  requiresHumanApproval: z.literal(true),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  orderCount: z.number().int().nonnegative(),
  skippedOrderCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  grossRevenue: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  returnsAndDiscounts: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  netRevenue: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  platformFees: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  shippingFees: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  netPayout: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  totalCodAmount: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  reconciledVariance: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/).nullable(),
  falseShortfallSuppressed: z.boolean(),
  doubleTaxWarning: z.boolean(),
  requiresAccountantSignOff: z.boolean(),
  draftLines: z.array(zPosDraftJournalLine).max(12),
  warnings: z.array(z.string().max(500)).max(50),
});
export type PosReconciliationPreview = z.infer<typeof zPosReconciliationPreview>;

const POS_RETAILER_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const POS_HARAVAN_SHOP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const zPosKiotVietConnectInput = z
  .strictObject({
    platform: z.literal('kiotviet'),
    retailer: z.string().trim().regex(POS_RETAILER_SLUG_RE),
    clientId: z.string().trim().min(1).max(256).optional(),
    clientSecret: z.string().trim().min(1).max(512).optional(),
    accessToken: z.string().trim().min(1).max(4096).optional(),
  })
  .refine((v) => Boolean(v.accessToken) || Boolean(v.clientId && v.clientSecret), {
    message: 'KiotViet requires either accessToken or both clientId and clientSecret.',
  });

export const zPosSapoConnectInput = z
  .strictObject({
    platform: z.literal('sapo'),
    storeDomain: z.string().trim().min(1).max(253),
    accessToken: z.string().trim().min(1).max(4096).optional(),
    apiKey: z.string().trim().min(1).max(256).optional(),
    apiSecret: z.string().trim().min(1).max(512).optional(),
  })
  .refine((v) => Boolean(v.accessToken) || Boolean(v.apiKey && v.apiSecret), {
    message: 'Sapo requires either accessToken or both apiKey and apiSecret.',
  });

export const zPosHaravanConnectInput = z.strictObject({
  platform: z.literal('haravan'),
  shopId: z.string().trim().regex(POS_HARAVAN_SHOP_ID_RE),
  shopName: z.string().trim().min(1).max(160).optional(),
  accessToken: z.string().trim().min(1).max(4096),
});

export const zPosConnectInput = z.discriminatedUnion('platform', [
  zPosKiotVietConnectInput,
  zPosSapoConnectInput,
  zPosHaravanConnectInput,
]);
export type PosConnectInput = z.infer<typeof zPosConnectInput>;

export const zPosTestDraftResult = z.object({
  state: zPosTestState,
  platform: zPosPlatform,
  checkedAt: z.iso.datetime({ offset: true }),
  errorCode: z.string().max(64).optional(),
});
export type PosTestDraftResult = z.infer<typeof zPosTestDraftResult>;

// Wave 41-3 (Refs #14018): create an unposted, balanced R3 draft voucher proposal from a verified POS preview blob.
export const POS_DRAFT_PROPOSAL_AI_STATES = ['off', 'used', 'busy', 'budget', 'failed', 'refused'] as const;
export type PosDraftProposalAiState = (typeof POS_DRAFT_PROPOSAL_AI_STATES)[number];

export const zPosDraftProposalInput = z.strictObject({
  id: zId,
  expectedPreviewSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  partyId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zId.optional(),
});
export type PosDraftProposalInput = z.infer<typeof zPosDraftProposalInput>;

export const zPosDraftProposalResult = z.object({
  proposalId: zId,
  duplicate: z.boolean(),
  alreadyPosted: z.boolean(),
  previewSha256: z.string().regex(/^[0-9a-f]{64}$/),
  periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  platform: zPosPlatform,
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  total: z.string().regex(/^-?\d+(?:\.\d{1,4})?$/),
  lineCount: z.number().int().positive(),
  doubleTaxWarning: z.boolean(),
  requiresAccountantSignOff: z.boolean(),
  warnings: z.array(z.string().max(500)).max(50),
  ai: z.enum(POS_DRAFT_PROPOSAL_AI_STATES),
  memo: z.string().max(600),
});
export type PosDraftProposalResult = z.infer<typeof zPosDraftProposalResult>;
