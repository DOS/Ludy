// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for read-only Vietnamese SME POS Open API connectors (KiotViet, Sapo, Haravan; Refs #13903).
// - Uses existing ludy_kernel.channel_connection metadata (provider: pos_kiotviet | pos_sapo | pos_haravan)
//   and existing CredentialBroker (seal/open) with zero migrations and zero edits to credentials.ts or http.ts.
// - Produces read-only reconciliation previews and balanced draft journal proposals using decimal.js
//   (@ludy/l10n-vn money helpers) and @ludy/mod-finance reconcileMarketplaceWithholding.
// - Never mutates inventory or POS orders and never auto-posts journal entries.
import {
  createPosApiConnector,
  normalizeSapoStoreDomain,
  POS_PLATFORM_LABELS,
  POS_PLATFORM_TO_PROVIDER,
  POS_PROVIDER_TO_PLATFORM,
  PosConnectorError,
  validatePosCredentials,
  type PosApiConnectorOptions,
  type PosConnectionTestResult,
  type PosCredentials,
  type PosPlatform,
  type PosProviderId,
  type PosSyncResult,
} from '@ludy/channel';
import type { PosDraftJournalLine, PosReconciliationPreview } from '@ludy/kernel-contract';
import type { CredentialBroker, SealedCredential } from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  reconcileMarketplaceWithholding,
  type MarketplaceSellerKind,
  type MarketplaceWithholdingReconcileResult,
} from '@ludy/mod-finance';
import { z } from 'zod';

const RETAILER_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const HARAVAN_SHOP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PERIOD_YM_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const zPosKiotVietCredentials = z
  .strictObject({
    platform: z.literal('kiotviet'),
    retailer: z.string().trim().regex(RETAILER_SLUG_RE),
    clientId: z.string().trim().min(1).max(256).optional(),
    clientSecret: z.string().trim().min(1).max(512).optional(),
    accessToken: z.string().trim().min(1).max(4096).optional(),
    apiBaseUrl: z.string().trim().min(1).max(256).optional(),
    authTokenUrl: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => Boolean(v.accessToken) || Boolean(v.clientId && v.clientSecret), {
    message: 'KiotViet requires either accessToken or both clientId and clientSecret.',
  });

export const zPosSapoCredentials = z
  .strictObject({
    platform: z.literal('sapo'),
    storeDomain: z.string().trim().min(1).max(253),
    accessToken: z.string().trim().min(1).max(4096).optional(),
    apiKey: z.string().trim().min(1).max(256).optional(),
    apiSecret: z.string().trim().min(1).max(512).optional(),
    apiBaseUrl: z.string().trim().min(1).max(256).optional(),
  })
  .refine((v) => Boolean(v.accessToken) || Boolean(v.apiKey && v.apiSecret), {
    message: 'Sapo requires either accessToken or both apiKey and apiSecret.',
  });

export const zPosHaravanCredentials = z.strictObject({
  platform: z.literal('haravan'),
  accessToken: z.string().trim().min(1).max(4096),
  // Stable ASCII Haravan shop id/domain required so connections never collide on omitted or diacritic shop names.
  shopId: z.string().trim().regex(HARAVAN_SHOP_ID_RE),
  shopName: z.string().trim().min(1).max(160).optional(),
  apiBaseUrl: z.string().trim().min(1).max(256).optional(),
});

export const zPosCredentialsInput = z.discriminatedUnion('platform', [
  zPosKiotVietCredentials,
  zPosSapoCredentials,
  zPosHaravanCredentials,
]);

export interface PosChannelConnectionRecord {
  readonly id: string;
  readonly orgId: string;
  readonly provider: PosProviderId;
  readonly externalAccountId: string;
  readonly displayName: string;
  readonly status: 'active' | 'expired' | 'revoked' | 'error';
  readonly sealed: SealedCredential;
}

export interface PosChannelConnectionMetadata {
  readonly provider: PosProviderId;
  readonly externalAccountId: string;
  readonly displayName: string;
  readonly scopes: readonly string[];
  readonly credential: {
    readonly keyId: string;
    readonly envelope: string;
  };
}

export function providerForPosPlatform(platform: PosPlatform): PosProviderId {
  return POS_PLATFORM_TO_PROVIDER[platform];
}

export function platformForPosProvider(provider: PosProviderId): PosPlatform {
  return POS_PROVIDER_TO_PLATFORM[provider];
}

function normalizePosAccountSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  if (!cleaned) {
    throw new PosConnectorError('POS_INVALID_CREDENTIALS', 'Unable to derive a valid POS external account id.', {
      status: 400,
    });
  }
  return cleaned;
}

export function buildPosExternalAccountId(credentials: PosCredentials): string {
  if (credentials.platform === 'kiotviet') {
    return `kiotviet:${normalizePosAccountSlug(credentials.retailer)}`;
  }
  if (credentials.platform === 'sapo') {
    return `sapo:${normalizeSapoStoreDomain(credentials.storeDomain)}`;
  }
  const shopId = credentials.shopId?.trim() ?? '';
  if (!HARAVAN_SHOP_ID_RE.test(shopId)) {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      'Haravan requires a stable ASCII shopId (1-64 alphanumeric, dot, dash, or underscore characters).',
      { status: 400, platform: 'haravan' },
    );
  }
  return `haravan:${shopId.toLowerCase()}`;
}

export function buildPosDisplayName(credentials: PosCredentials): string {
  if (credentials.platform === 'kiotviet') {
    return `${POS_PLATFORM_LABELS.kiotviet} (${credentials.retailer})`;
  }
  if (credentials.platform === 'sapo') {
    return `${POS_PLATFORM_LABELS.sapo} (${normalizeSapoStoreDomain(credentials.storeDomain)})`;
  }
  return credentials.shopName?.trim()
    ? `${POS_PLATFORM_LABELS.haravan} (${credentials.shopName.trim().slice(0, 80)})`
    : POS_PLATFORM_LABELS.haravan;
}

/**
 * Validates POS credentials, seals them with the existing CredentialBroker bound to
 * (orgId, provider, externalAccountId), and returns channel_connection metadata with zero plaintext secrets.
 */
export function preparePosChannelConnection(params: {
  readonly broker: CredentialBroker;
  readonly orgId: string;
  readonly credentials: PosCredentials;
}): PosChannelConnectionMetadata {
  const orgId = params.orgId.trim();
  if (!orgId) {
    throw new PosConnectorError('POS_INVALID_SCOPE', 'POS connection requires a valid orgId.', { status: 400 });
  }
  const parsed = zPosCredentialsInput.parse(params.credentials) as PosCredentials;
  const validated = validatePosCredentials(parsed);
  const provider = providerForPosPlatform(validated.platform);
  const externalAccountId = buildPosExternalAccountId(validated);
  const displayName = buildPosDisplayName(validated);
  const sealed = params.broker.seal(JSON.stringify(validated), { orgId, provider, externalAccountId });

  return {
    provider,
    externalAccountId,
    displayName,
    scopes: ['read_only'],
    credential: {
      keyId: sealed.keyId,
      envelope: sealed.envelope.toString('base64'),
    },
  };
}

/**
 * Opens a sealed POS credential strictly bound to the caller's orgId and connection provider.
 */
export function openPosChannelCredentials(params: {
  readonly broker: CredentialBroker;
  readonly orgId: string;
  readonly connection: PosChannelConnectionRecord;
}): PosCredentials {
  const orgId = params.orgId.trim();
  if (!orgId || params.connection.orgId !== orgId) {
    throw new PosConnectorError('POS_INVALID_SCOPE', 'Cross-tenant POS credential access is forbidden.', {
      status: 403,
    });
  }
  const plaintext = params.broker.open(params.connection.sealed, {
    orgId,
    provider: params.connection.provider,
    externalAccountId: params.connection.externalAccountId,
  });
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    throw new PosConnectorError('POS_INVALID_CREDENTIALS', 'Stored POS credential payload is corrupted.', {
      status: 500,
    });
  }
  const parsed = zPosCredentialsInput.parse(raw) as PosCredentials;
  const validated = validatePosCredentials(parsed);
  const expectedPlatform = platformForPosProvider(params.connection.provider);
  if (validated.platform !== expectedPlatform) {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      `Stored credential platform "${validated.platform}" does not match connection provider "${params.connection.provider}".`,
      { status: 400, platform: expectedPlatform },
    );
  }
  return validated;
}

export interface PosReconciliationPreviewOptions {
  readonly sellerKind?: MarketplaceSellerKind;
  readonly settlementDate?: string;
  readonly bankNetReceived?: string;
  readonly platformWithheldVat?: string;
  readonly platformWithheldPit?: string;
  readonly otherAdjustments?: string;
}

function defaultSettlementDateForPeriod(periodYm: string): string {
  const match = PERIOD_YM_RE.exec(periodYm);
  if (!match) {
    throw new PosConnectorError('POS_INVALID_PERIOD', `Invalid accounting periodYm "${periodYm}".`, { status: 400 });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${match[1]}-${match[2]}-${String(lastDay).padStart(2, '0')}`;
}

/**
 * Produces a read-only reconciliation preview and balanced draft journal proposal from a POS sync.
 * All arithmetic uses decimal.js via @ludy/l10n-vn. Reuses @ludy/mod-finance reconcileMarketplaceWithholding
 * for Decree 117/2025 & Decree 252/2026 withholding checks. Never posts or mutates inventory.
 */
export function buildPosReconciliationPreview(
  sync: PosSyncResult,
  options: PosReconciliationPreviewOptions = {},
): {
  readonly preview: PosReconciliationPreview;
  readonly withholding: MarketplaceWithholdingReconcileResult;
} {
  const sellerKind: MarketplaceSellerKind = options.sellerKind ?? 'company';
  const settlementDate = options.settlementDate ?? defaultSettlementDateForPeriod(sync.periodYm);
  const grossSales = money(sync.grossRevenue);
  const returnsAndDiscounts = money(sync.returnsAndDiscounts);
  const platformFees = money(sync.platformFees);
  const shippingFees = money(sync.shippingFees);
  const totalFees = platformFees.plus(shippingFees);
  const withheldVat = money(options.platformWithheldVat ?? '0');
  const withheldPit = money(options.platformWithheldPit ?? '0');
  const otherAdjustments = money(options.otherAdjustments ?? '0');
  const hasBankData = options.bankNetReceived !== undefined;
  const bankNetReceived = hasBankData ? money(options.bankNetReceived) : money('0');

  if (platformFees.isNegative() || shippingFees.isNegative() || withheldVat.isNegative() || withheldPit.isNegative()) {
    throw new PosConnectorError(
      'POS_INVALID_MONEY',
      'POS fees and platform-withheld tax amounts must be non-negative for draft reconciliation preview.',
      { status: 400, platform: sync.platform },
    );
  }

  const withholding = reconcileMarketplaceWithholding({
    sellerKind,
    settlementDate,
    grossSales: toMoney(grossSales),
    sellerDiscount: toMoney(returnsAndDiscounts),
    refunds: '0',
    platformFees: toMoney(totalFees),
    platformWithheldVat: toMoney(withheldVat),
    platformWithheldPit: toMoney(withheldPit),
    otherAdjustments: toMoney(otherAdjustments),
    bankNetReceived: toMoney(bankNetReceived),
  });

  const label = POS_PLATFORM_LABELS[sync.platform];
  const draftLines: PosDraftJournalLine[] = [];
  const netRevenueDec = money(withholding.receivableBeforeWithholding);
  const withheldTotalDec = money(withholding.platformWithheldTotal);
  const netReceivableBeforeOtherDec = netRevenueDec.minus(totalFees).minus(withheldTotalDec);

  if (netRevenueDec.greaterThan(0)) {
    // Draft only: double-entry TT133/TT200 proposal balanced to max(netRevenueDec, totalFees + withheldTotalDec); never auto-posted.
    if (netReceivableBeforeOtherDec.greaterThan(0)) {
      draftLines.push({
        account: '131',
        debit: toMoney(netReceivableBeforeOtherDec),
        credit: '0',
        memo: `${label} ${sync.periodYm}: Draft net receivable from POS sales (not posted)`,
      });
    } else if (netReceivableBeforeOtherDec.isNegative()) {
      draftLines.push({
        account: '3388',
        debit: '0',
        credit: toMoney(netReceivableBeforeOtherDec.abs()),
        memo: `${label} ${sync.periodYm}: Draft net payable to POS platform (fees exceed sales)`,
      });
    }
    if (totalFees.greaterThan(0)) {
      draftLines.push({
        account: '6421',
        debit: toMoney(totalFees),
        credit: '0',
        memo: `${label} ${sync.periodYm}: POS platform and seller-borne shipping fees`,
      });
    }
    if (withheldTotalDec.greaterThan(0)) {
      draftLines.push({
        account: '1388',
        debit: toMoney(withheldTotalDec),
        credit: '0',
        memo: `${label} ${sync.periodYm}: Tax withheld pending reconciliation (review account #61)`,
      });
    }
    draftLines.push({
      account: '5111',
      debit: '0',
      credit: toMoney(netRevenueDec),
      memo: `${label} ${sync.periodYm}: Draft net sales revenue from read-only pull`,
    });

    const totalDebitCheck = draftLines.reduce((acc, line) => acc.plus(money(line.debit)), money('0'));
    const totalCreditCheck = draftLines.reduce((acc, line) => acc.plus(money(line.credit)), money('0'));
    if (!totalDebitCheck.equals(totalCreditCheck)) {
      throw new PosConnectorError(
        'POS_INVALID_MONEY',
        'Generated POS draft journal proposal is unbalanced.',
        { status: 500, platform: sync.platform },
      );
    }
  }

  const warnings: string[] = [...sync.warnings];
  let requiresAccountantSignOff = sync.truncated || sync.warnings.length > 0;
  const syncNetPayoutDec = money(sync.netPayout);
  const derivedPreWithholdingDec = money(withholding.expectedBankWithoutWithholding).minus(otherAdjustments);
  if (!syncNetPayoutDec.equals(derivedPreWithholdingDec)) {
    requiresAccountantSignOff = true;
    warnings.push(
      `Upstream POS net payout (${toMoney(syncNetPayoutDec)}) differs from derived pre-withholding payout (${toMoney(derivedPreWithholdingDec)}); review fee or adjustment lines before posting.`,
    );
  }
  if (!otherAdjustments.isZero()) {
    requiresAccountantSignOff = true;
    warnings.push(
      `Non-zero otherAdjustments (${toMoney(otherAdjustments)}) is reflected in expected net payout but not auto-mapped to draft journal lines; accountant review is required.`,
    );
  }
  if (!netRevenueDec.greaterThan(0) && (totalFees.greaterThan(0) || withheldTotalDec.greaterThan(0) || netRevenueDec.isNegative())) {
    requiresAccountantSignOff = true;
    warnings.push(
      'Net POS revenue is zero or negative while fees, withheld tax, or refunds exist; draft journal lines were not auto-generated and accountant review is required.',
    );
  }
  for (const w of withholding.warnings) {
    if (!hasBankData && w.code === 'unreconciled_variance') continue;
    requiresAccountantSignOff = true;
    warnings.push(`[${w.code}] ${w.messageEn}`);
  }
  if (!hasBankData) {
    warnings.push('No bank deposit figure was supplied; bank reconciliation variance is pending.');
  }

  const preview: PosReconciliationPreview = {
    orgId: sync.orgId,
    platform: sync.platform,
    provider: sync.provider,
    periodYm: sync.periodYm,
    sourceDocumentId: sync.sourceDocumentId,
    ...(sync.canonicalShopId ? { canonicalShopId: sync.canonicalShopId } : {}),
    status: 'draft_proposal',
    readOnly: true,
    autoPosted: false,
    inventoryMutated: false,
    posWritesPerformed: 0,
    requiresHumanApproval: true,
    currencyCode: sync.currencyCode,
    orderCount: sync.orderCount,
    skippedOrderCount: sync.skippedOrderCount,
    truncated: sync.truncated,
    grossRevenue: toMoney(grossSales),
    returnsAndDiscounts: toMoney(returnsAndDiscounts),
    netRevenue: toMoney(netRevenueDec),
    platformFees: toMoney(platformFees),
    shippingFees: toMoney(shippingFees),
    netPayout: withholding.expectedBankAfterWithholding,
    totalCodAmount: toMoney(money(sync.totalCodAmount)),
    reconciledVariance: hasBankData ? withholding.reconciledVariance : null,
    falseShortfallSuppressed: hasBankData ? withholding.falseShortfallSuppressed : false,
    doubleTaxWarning: withholding.doubleTaxWarning,
    requiresAccountantSignOff,
    draftLines,
    warnings: warnings.slice(0, 50).map((w) => w.slice(0, 500)),
  };

  return { preview, withholding };
}

/**
 * Tests an existing POS channel connection without mutating POS data or logging secrets.
 */
export async function testPosConnection(params: {
  readonly broker: CredentialBroker;
  readonly orgId: string;
  readonly connection: PosChannelConnectionRecord;
  readonly connectorOptions?: PosApiConnectorOptions;
}): Promise<PosConnectionTestResult> {
  if (params.connection.status === 'revoked') {
    throw new PosConnectorError('POS_AUTH_FAILED', 'Cannot test a revoked POS connection.', {
      status: 409,
      platform: platformForPosProvider(params.connection.provider),
    });
  }
  const credentials = openPosChannelCredentials({
    broker: params.broker,
    orgId: params.orgId,
    connection: params.connection,
  });
  const connector = createPosApiConnector(credentials.platform, params.connectorOptions);
  return connector.testConnection(credentials);
}

/**
 * Performs a read-only period pull for an existing POS channel connection and builds a
 * reconciliation preview / draft proposal. Never writes to POS, inventory, or the ledger.
 */
export async function syncPosConnectionPeriod(params: {
  readonly broker: CredentialBroker;
  readonly orgId: string;
  readonly connection: PosChannelConnectionRecord;
  readonly periodYm: string;
  readonly currencyCode?: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly outOfPeriodPolicy?: 'allow' | 'reject';
  readonly connectorOptions?: PosApiConnectorOptions;
  readonly reconcileOptions?: PosReconciliationPreviewOptions;
}): Promise<{
  readonly sync: PosSyncResult;
  readonly preview: PosReconciliationPreview;
  readonly withholding: MarketplaceWithholdingReconcileResult;
}> {
  if (params.connection.status === 'revoked') {
    throw new PosConnectorError('POS_AUTH_FAILED', 'Cannot sync a revoked POS connection.', {
      status: 409,
      platform: platformForPosProvider(params.connection.provider),
    });
  }
  const credentials = openPosChannelCredentials({
    broker: params.broker,
    orgId: params.orgId,
    connection: params.connection,
  });
  const connector = createPosApiConnector(credentials.platform, params.connectorOptions);
  const sync = await connector.syncPeriod({
    scope: { orgId: params.orgId, periodYm: params.periodYm },
    credentials,
    ...(params.currencyCode !== undefined ? { currencyCode: params.currencyCode } : {}),
    ...(params.pageSize !== undefined ? { pageSize: params.pageSize } : {}),
    ...(params.maxPages !== undefined ? { maxPages: params.maxPages } : {}),
    ...(params.outOfPeriodPolicy !== undefined ? { outOfPeriodPolicy: params.outOfPeriodPolicy } : {}),
  });
  const { preview, withholding } = buildPosReconciliationPreview(sync, params.reconcileOptions);
  return { sync, preview, withholding };
}
