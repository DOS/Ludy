// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Haravan Open API adapter (https://apis.haravan.com/com/orders.json).
// Enforces pinned HTTPS host, redirect blocking, byte caps, lossless money, and explicit currency
// checks. Never mutates inventory or orders; drops buyer PII at the edge (Refs #13903).
import {
  assertAllowedPosApiUrl,
  assertOrderCurrencyMatches,
  assertPosScope,
  buildConnectorBaseConfig,
  buildPosSourceDocumentId,
  clampBoundedInt,
  DEFAULT_POS_MAX_PAGES,
  DEFAULT_POS_PAGE_SIZE,
  executePinnedGetJson,
  finalizePosSyncResult,
  formatExactDecimal2,
  HARAVAN_DEFAULT_API_BASE_URL,
  isCancelledStatusLabel,
  isCodPaymentLabel,
  isObjectRecord,
  mapErrorToTestState,
  MAX_POS_MAX_PAGES,
  normalizeExpectedCurrency,
  normalizeForStatusMatch,
  normalizePosDateToUtc7,
  parseExactDecimal,
  PosConnectorError,
  resolvePeriodDateBounds,
  sumNestedLineAmounts,
  sumRefundAmounts,
  validatePosCredentials,
  ZERO_POS_DECIMAL,
  type PosApiConnector,
  type PosApiConnectorOptions,
  type PosConnectionTestResult,
  type PosCredentials,
  type PosNormalizedOrderRow,
  type PosSyncInput,
  type PosSyncResult,
} from './shared.ts';

// Haravan REST /com/orders.json caps page size at 50 items per request.
const HARAVAN_MAX_PAGE_SIZE = 50;

async function verifyHaravanShopId(params: {
  readonly baseOrigin: string;
  readonly expectedShopId: string;
  readonly accessToken: string;
  readonly fetchImpl: NonNullable<PosApiConnectorOptions['fetchImpl']>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}): Promise<string | undefined> {
  const expected = params.expectedShopId.trim().toLowerCase();
  if (!expected) return undefined;
  const shopUrl = new URL('/com/shop.json', params.baseOrigin);
  const payload = await executePinnedGetJson({
    platform: 'haravan',
    url: shopUrl.toString(),
    headers: { Authorization: `Bearer ${params.accessToken}` },
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
    maxResponseBytes: params.maxResponseBytes,
    secretsToScrub: [params.accessToken],
  });
  const shop = payload.shop;
  if (!isObjectRecord(shop)) {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      'Haravan /com/shop.json response is missing the shop object.',
      { status: 502, platform: 'haravan' },
    );
  }
  const rawDomain = typeof shop.myharavan_domain === 'string' ? shop.myharavan_domain.trim().toLowerCase() : '';
  const bareDomainSlug = rawDomain.endsWith('.myharavan.com') ? rawDomain.slice(0, -'.myharavan.com'.length) : '';
  const altDomain = typeof shop.domain === 'string' ? shop.domain.trim().toLowerCase() : '';
  const candidates = [
    shop.id !== undefined && shop.id !== null ? String(shop.id) : '',
    rawDomain,
    bareDomainSlug,
    altDomain,
  ]
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (!candidates.includes(expected)) {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      'Haravan access token does not match the configured shopId.',
      { status: 403, platform: 'haravan' },
    );
  }
  const canonicalId = shop.id !== undefined && shop.id !== null ? String(shop.id).trim() : '';
  if (!/^\d+$/.test(canonicalId)) {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      'Haravan /com/shop.json response is missing a numeric shop.id.',
      { status: 502, platform: 'haravan' },
    );
  }
  return canonicalId;
}

export function createHaravanConnector(options: PosApiConnectorOptions = {}): PosApiConnector {
  const cfg = buildConnectorBaseConfig(options);

  return {
    platform: 'haravan',
    provider: 'pos_haravan',

    async testConnection(credentials: PosCredentials): Promise<PosConnectionTestResult> {
      const checkedAt = cfg.now().toISOString();
      try {
        const validated = validatePosCredentials(credentials);
        if (validated.platform !== 'haravan') {
          throw new PosConnectorError(
            'POS_INVALID_CREDENTIALS',
            `Expected haravan credentials, got ${validated.platform}.`,
            { status: 400, platform: 'haravan' },
          );
        }
        const baseOrigin = assertAllowedPosApiUrl(
          'haravan',
          validated.apiBaseUrl ?? HARAVAN_DEFAULT_API_BASE_URL,
          { purpose: 'api' },
        ).origin;
        if (validated.shopId) {
          await verifyHaravanShopId({
            baseOrigin,
            expectedShopId: validated.shopId,
            accessToken: validated.accessToken,
            fetchImpl: cfg.fetchImpl,
            timeoutMs: cfg.timeoutMs,
            maxResponseBytes: cfg.maxResponseBytes,
          });
        }
        const url = new URL('/com/orders.json', baseOrigin);
        url.searchParams.set('limit', '1');
        url.searchParams.set('page', '1');
        const payload = await executePinnedGetJson({
          platform: 'haravan',
          url: url.toString(),
          headers: { Authorization: `Bearer ${validated.accessToken}` },
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          secretsToScrub: [validated.accessToken],
        });
        if (!Array.isArray(payload.orders)) {
          return { state: 'invalid_response', platform: 'haravan', checkedAt, errorCode: 'POS_INVALID_RESPONSE' };
        }
        return { state: 'works', platform: 'haravan', checkedAt };
      } catch (error) {
        const mapped = mapErrorToTestState(error);
        return {
          state: mapped.state,
          platform: 'haravan',
          checkedAt,
          ...(mapped.errorCode ? { errorCode: mapped.errorCode } : {}),
        };
      }
    },

    async syncPeriod(input: PosSyncInput): Promise<PosSyncResult> {
      const scope = assertPosScope(input.scope);
      const validated = validatePosCredentials(input.credentials);
      if (validated.platform !== 'haravan') {
        throw new PosConnectorError(
          'POS_INVALID_CREDENTIALS',
          `Expected haravan credentials, got ${validated.platform}.`,
          { status: 400, platform: 'haravan' },
        );
      }

      const pageSize = clampBoundedInt(input.pageSize, DEFAULT_POS_PAGE_SIZE, 1, HARAVAN_MAX_PAGE_SIZE);
      const maxPages = clampBoundedInt(input.maxPages, DEFAULT_POS_MAX_PAGES, 1, MAX_POS_MAX_PAGES);
      const currencyCode = normalizeExpectedCurrency(input.currencyCode, 'haravan');
      const outOfPeriodPolicy = input.outOfPeriodPolicy ?? 'reject';
      const bounds = resolvePeriodDateBounds(scope.periodYm);
      const baseOrigin = assertAllowedPosApiUrl(
        'haravan',
        validated.apiBaseUrl ?? HARAVAN_DEFAULT_API_BASE_URL,
        { purpose: 'api' },
      ).origin;
      const secretsToScrub = [validated.accessToken];

      let canonicalShopId: string | undefined;
      if (validated.shopId) {
        canonicalShopId = await verifyHaravanShopId({
          baseOrigin,
          expectedShopId: validated.shopId,
          accessToken: validated.accessToken,
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
        });
      }

      const orders: PosNormalizedOrderRow[] = [];
      const seenOrderIds = new Set<string>();
      const warnings: string[] = [];
      let pagesFetched = 0;
      let skippedOrderCount = 0;
      let duplicateOrderCount = 0;
      let missingDateCount = 0;
      let nonZeroTaxWithLineItemsCount = 0;
      let partiallyPaidWithoutOutstandingCount = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const url = new URL('/com/orders.json', baseOrigin);
        url.searchParams.set('limit', String(pageSize));
        url.searchParams.set('page', String(page));
        url.searchParams.set('created_at_min', bounds.startIsoUtc7);
        url.searchParams.set('created_at_max', bounds.endIsoUtc7);
        url.searchParams.set('status', 'any');

        const payload = await executePinnedGetJson({
          platform: 'haravan',
          url: url.toString(),
          headers: { Authorization: `Bearer ${validated.accessToken}` },
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          secretsToScrub,
        });
        pagesFetched += 1;

        const pageItems = payload.orders;
        if (!Array.isArray(pageItems)) {
          throw new PosConnectorError(
            'POS_INVALID_RESPONSE',
            'Haravan /com/orders.json response is missing the orders array.',
            { status: 502, platform: 'haravan' },
          );
        }

        for (const raw of pageItems) {
          if (!isObjectRecord(raw)) continue;
          const orderId =
            typeof raw.order_number === 'string' && raw.order_number.trim()
              ? raw.order_number.trim()
              : typeof raw.name === 'string' && raw.name.trim()
                ? raw.name.trim()
                : raw.id !== undefined && raw.id !== null
                  ? String(raw.id)
                  : '';
          if (!orderId) {
            skippedOrderCount += 1;
            continue;
          }
          if (seenOrderIds.has(orderId)) {
            skippedOrderCount += 1;
            duplicateOrderCount += 1;
            continue;
          }
          seenOrderIds.add(orderId);

          const cancelledStatus = typeof raw.cancelled_status === 'string' ? raw.cancelled_status.trim() : '';
          const financialStatus = typeof raw.financial_status === 'string' ? raw.financial_status.trim() : '';
          const statusText = cancelledStatus || financialStatus || 'completed';

          const isHaravanCancelled =
            (raw.cancelled_at !== null && raw.cancelled_at !== undefined && raw.cancelled_at !== '') ||
            isCancelledStatusLabel(cancelledStatus) ||
            isCancelledStatusLabel(financialStatus);

          if (isHaravanCancelled) {
            skippedOrderCount += 1;
            continue;
          }

          const parsedOrderDate =
            normalizePosDateToUtc7(raw.created_at) ?? normalizePosDateToUtc7(raw.closed_at);
          if (!parsedOrderDate) {
            missingDateCount += 1;
            if (outOfPeriodPolicy === 'reject') {
              skippedOrderCount += 1;
              continue;
            }
          }
          const orderDate = parsedOrderDate ?? bounds.startDate;
          if (!orderDate.startsWith(`${scope.periodYm}-`) && outOfPeriodPolicy === 'reject') {
            skippedOrderCount += 1;
            continue;
          }

          assertOrderCurrencyMatches(raw, currencyCode, orderId, 'haravan');

          const discountDec = parseExactDecimal(raw.total_discounts, 'total_discounts', 'haravan');
          const refundDec =
            raw.refund_amount !== undefined && raw.refund_amount !== null
              ? parseExactDecimal(raw.refund_amount, 'refund_amount', 'haravan')
              : sumRefundAmounts(raw.refunds, 'haravan');
          const buyerShippingDec =
            raw.total_shipping_price !== undefined && raw.total_shipping_price !== null
              ? parseExactDecimal(raw.total_shipping_price, 'total_shipping_price', 'haravan')
              : sumNestedLineAmounts(raw.shipping_lines, ['price'], 'shipping_lines.price', 'haravan');
          const taxDec = parseExactDecimal(raw.total_tax, 'total_tax', 'haravan');
          const hasLineItemsPrice = raw.total_line_items_price !== undefined && raw.total_line_items_price !== null;
          if (hasLineItemsPrice && !taxDec.isZero()) {
            nonZeroTaxWithLineItemsCount += 1;
          }
          const totalLineItemsDec = hasLineItemsPrice
            ? parseExactDecimal(raw.total_line_items_price, 'total_line_items_price', 'haravan')
            : parseExactDecimal(raw.total_price, 'total_price', 'haravan')
                .minus(buyerShippingDec)
                .minus(taxDec)
                .plus(discountDec);

          const returnsAndDiscountsDec = discountDec.plus(refundDec);
          const netRevDec = totalLineItemsDec.minus(returnsAndDiscountsDec);

          // In Haravan REST API, shipping_lines[].price is buyer-paid; only seller-borne shipping deducts from payout.
          const sellerShippingDec = parseExactDecimal(
            raw.seller_shipping_fee ?? raw.shipping_fee_seller,
            'seller_shipping_fee',
            'haravan',
          );

          const platformFeeDec =
            raw.platform_fee !== undefined && raw.platform_fee !== null
              ? parseExactDecimal(raw.platform_fee, 'platform_fee', 'haravan')
              : raw.service_fee !== undefined && raw.service_fee !== null
                ? parseExactDecimal(raw.service_fee, 'service_fee', 'haravan')
                : parseExactDecimal(raw.total_fee, 'total_fee', 'haravan');

          const netPayoutDec =
            raw.net_payout !== undefined && raw.net_payout !== null
              ? parseExactDecimal(raw.net_payout, 'net_payout', 'haravan')
              : netRevDec.minus(platformFeeDec).minus(sellerShippingDec);

          const paymentMethod =
            typeof raw.gateway === 'string' && raw.gateway.trim() ? raw.gateway.trim() : undefined;

          // COD is cash collected from the buyer (never reduced by seller-side fees or seller-borne shipping).
          const normFinancialStatus = normalizeForStatusMatch(financialStatus);
          const isPaid =
            normFinancialStatus === 'paid' ||
            normFinancialStatus === 'refunded' ||
            normFinancialStatus === 'partially refunded';
          const isPartiallyPaid = normFinancialStatus === 'partially paid';
          const hasExplicitCod = raw.cod_amount !== undefined && raw.cod_amount !== null;
          const hasOutstanding = raw.total_outstanding !== undefined && raw.total_outstanding !== null;
          const buyerGrossTotalDec =
            raw.total_price !== undefined && raw.total_price !== null
              ? parseExactDecimal(raw.total_price, 'total_price', 'haravan').minus(refundDec)
              : netRevDec.plus(buyerShippingDec).plus(taxDec);
          if (!hasExplicitCod && !hasOutstanding && isPartiallyPaid && paymentMethod && isCodPaymentLabel(paymentMethod)) {
            partiallyPaidWithoutOutstandingCount += 1;
          }
          const outstandingDec = hasOutstanding
            ? parseExactDecimal(raw.total_outstanding, 'total_outstanding', 'haravan')
            : isPaid || isPartiallyPaid
              ? ZERO_POS_DECIMAL
              : buyerGrossTotalDec;
          const codDec = hasExplicitCod
            ? parseExactDecimal(raw.cod_amount, 'cod_amount', 'haravan')
            : paymentMethod && isCodPaymentLabel(paymentMethod)
              ? outstandingDec.greaterThan(0)
                ? outstandingDec
                : ZERO_POS_DECIMAL
              : ZERO_POS_DECIMAL;

          const invoiceNumber =
            typeof raw.einvoice_number === 'string' && raw.einvoice_number.trim()
              ? raw.einvoice_number.trim()
              : undefined;

          orders.push({
            orderId,
            orderDate,
            status: statusText,
            grossRevenue: formatExactDecimal2(totalLineItemsDec),
            returnsAndDiscounts: formatExactDecimal2(returnsAndDiscountsDec),
            netRevenue: formatExactDecimal2(netRevDec),
            platformFees: formatExactDecimal2(platformFeeDec),
            shippingFees: formatExactDecimal2(sellerShippingDec),
            netPayout: formatExactDecimal2(netPayoutDec),
            codAmount: formatExactDecimal2(codDec),
            ...(paymentMethod ? { paymentMethod } : {}),
            ...(invoiceNumber ? { invoiceNumber } : {}),
          });
        }

        if (pageItems.length === 0 || pageItems.length < pageSize) break;
        if (page === maxPages) {
          truncated = true;
          warnings.push(`Haravan sync reached maxPages=${maxPages}; additional orders may remain unfetched.`);
        }
      }

      if (duplicateOrderCount > 0) {
        warnings.push(`Skipped ${duplicateOrderCount} duplicate Haravan order(s) across pages.`);
      }
      if (missingDateCount > 0) {
        warnings.push(
          `Encountered ${missingDateCount} Haravan order(s) with missing or invalid dates (${outOfPeriodPolicy === 'reject' ? 'skipped' : 'assigned period start date'}).`,
        );
      }
      if (nonZeroTaxWithLineItemsCount > 0) {
        warnings.push(
          `Found ${nonZeroTaxWithLineItemsCount} Haravan order(s) with non-zero total_tax and total_line_items_price; verify whether prices are VAT-inclusive before posting revenue.`,
        );
      }
      if (partiallyPaidWithoutOutstandingCount > 0) {
        warnings.push(
          `Found ${partiallyPaidWithoutOutstandingCount} partially_paid Haravan COD order(s) without total_outstanding or cod_amount; COD was left at 0.00 pending verification.`,
        );
      }

      return finalizePosSyncResult({
        scope,
        platform: 'haravan',
        pagesFetched,
        truncated,
        skippedOrderCount,
        orders,
        currencyCode,
        sourceDocumentId: buildPosSourceDocumentId('haravan', scope, input.sourceDocumentId),
        ...(canonicalShopId ? { canonicalShopId } : {}),
        syncedAt: input.syncedAt ?? cfg.now().toISOString(),
        warnings,
      });
    },
  };
}
