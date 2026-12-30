// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Sapo Open API adapter (https://<store>.mysapo.net/admin/orders.json).
// Enforces strict single-label *.mysapo.net pinning, redirect blocking, byte caps, lossless money,
// and explicit currency checks. Never mutates inventory or orders; drops buyer PII (Refs #13903).
import {
  assertAllowedPosApiUrl,
  assertOrderCurrencyMatches,
  assertPosScope,
  buildConnectorBaseConfig,
  buildPosSourceDocumentId,
  clampBoundedInt,
  decimalAdd,
  decimalSub,
  decimalZero,
  DEFAULT_POS_MAX_PAGES,
  DEFAULT_POS_PAGE_SIZE,
  executePinnedGetJson,
  finalizePosSyncResult,
  formatExactDecimal2,
  isCancelledStatusLabel,
  isCodPaymentLabel,
  isObjectRecord,
  mapErrorToTestState,
  MAX_POS_MAX_PAGES,
  MAX_POS_PAGE_SIZE,
  normalizeExpectedCurrency,
  normalizeForStatusMatch,
  normalizePosDateToUtc7,
  normalizeSapoStoreDomain,
  parseExactDecimal,
  PosConnectorError,
  resolvePeriodDateBounds,
  sumNestedLineAmounts,
  sumRefundAmounts,
  validatePosCredentials,
  type PosApiConnector,
  type PosApiConnectorOptions,
  type PosConnectionTestResult,
  type PosCredentials,
  type PosNormalizedOrderRow,
  type PosSyncInput,
  type PosSyncResult,
  type SapoCredentials,
} from './shared.ts';

function buildSapoAuthHeaders(credentials: SapoCredentials): {
  readonly headers: Record<string, string>;
  readonly secretsToScrub: (string | undefined)[];
} {
  if (credentials.accessToken) {
    return {
      headers: { 'X-Sapo-Access-Token': credentials.accessToken },
      secretsToScrub: [credentials.accessToken],
    };
  }
  if (credentials.apiKey && credentials.apiSecret) {
    const basic = Buffer.from(`${credentials.apiKey}:${credentials.apiSecret}`, 'utf8').toString('base64');
    return {
      headers: { Authorization: `Basic ${basic}` },
      secretsToScrub: [credentials.apiKey, credentials.apiSecret, basic],
    };
  }
  throw new PosConnectorError(
    'POS_INVALID_CREDENTIALS',
    'Sapo requires either accessToken or both apiKey and apiSecret.',
    { status: 400, platform: 'sapo' },
  );
}

export function createSapoConnector(options: PosApiConnectorOptions = {}): PosApiConnector {
  const cfg = buildConnectorBaseConfig(options);

  return {
    platform: 'sapo',
    provider: 'pos_sapo',

    async testConnection(credentials: PosCredentials): Promise<PosConnectionTestResult> {
      const checkedAt = cfg.now().toISOString();
      try {
        const validated = validatePosCredentials(credentials);
        if (validated.platform !== 'sapo') {
          throw new PosConnectorError(
            'POS_INVALID_CREDENTIALS',
            `Expected sapo credentials, got ${validated.platform}.`,
            { status: 400, platform: 'sapo' },
          );
        }
        const storeDomain = normalizeSapoStoreDomain(validated.storeDomain);
        const baseOrigin = assertAllowedPosApiUrl(
          'sapo',
          validated.apiBaseUrl ?? `https://${storeDomain}`,
          { purpose: 'api', expectedSapoDomain: storeDomain },
        ).origin;
        const auth = buildSapoAuthHeaders(validated);
        const url = new URL('/admin/orders.json', baseOrigin);
        url.searchParams.set('limit', '1');
        url.searchParams.set('page', '1');
        const payload = await executePinnedGetJson({
          platform: 'sapo',
          url: url.toString(),
          headers: auth.headers,
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          expectedSapoDomain: storeDomain,
          secretsToScrub: auth.secretsToScrub,
        });
        if (!Array.isArray(payload.orders)) {
          return { state: 'invalid_response', platform: 'sapo', checkedAt, errorCode: 'POS_INVALID_RESPONSE' };
        }
        return { state: 'works', platform: 'sapo', checkedAt };
      } catch (error) {
        const mapped = mapErrorToTestState(error);
        return {
          state: mapped.state,
          platform: 'sapo',
          checkedAt,
          ...(mapped.errorCode ? { errorCode: mapped.errorCode } : {}),
        };
      }
    },

    async syncPeriod(input: PosSyncInput): Promise<PosSyncResult> {
      const scope = assertPosScope(input.scope);
      const validated = validatePosCredentials(input.credentials);
      if (validated.platform !== 'sapo') {
        throw new PosConnectorError(
          'POS_INVALID_CREDENTIALS',
          `Expected sapo credentials, got ${validated.platform}.`,
          { status: 400, platform: 'sapo' },
        );
      }

      const pageSize = clampBoundedInt(input.pageSize, DEFAULT_POS_PAGE_SIZE, 1, MAX_POS_PAGE_SIZE);
      const maxPages = clampBoundedInt(input.maxPages, DEFAULT_POS_MAX_PAGES, 1, MAX_POS_MAX_PAGES);
      const currencyCode = normalizeExpectedCurrency(input.currencyCode, 'sapo');
      const outOfPeriodPolicy = input.outOfPeriodPolicy ?? 'reject';
      const bounds = resolvePeriodDateBounds(scope.periodYm);
      const storeDomain = normalizeSapoStoreDomain(validated.storeDomain);
      const baseOrigin = assertAllowedPosApiUrl(
        'sapo',
        validated.apiBaseUrl ?? `https://${storeDomain}`,
        { purpose: 'api', expectedSapoDomain: storeDomain },
      ).origin;
      const auth = buildSapoAuthHeaders(validated);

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
        const url = new URL('/admin/orders.json', baseOrigin);
        url.searchParams.set('limit', String(pageSize));
        url.searchParams.set('page', String(page));
        url.searchParams.set('created_on_min', bounds.startIsoUtc7);
        url.searchParams.set('created_on_max', bounds.endIsoUtc7);
        url.searchParams.set('status', 'any');

        const payload = await executePinnedGetJson({
          platform: 'sapo',
          url: url.toString(),
          headers: auth.headers,
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          expectedSapoDomain: storeDomain,
          secretsToScrub: auth.secretsToScrub,
        });
        pagesFetched += 1;

        const pageItems = payload.orders;
        if (!Array.isArray(pageItems)) {
          throw new PosConnectorError(
            'POS_INVALID_RESPONSE',
            'Sapo /admin/orders.json response is missing the orders array.',
            { status: 502, platform: 'sapo' },
          );
        }

        for (const raw of pageItems) {
          if (!isObjectRecord(raw)) continue;
          const orderId =
            typeof raw.name === 'string' && raw.name.trim()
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

          const statusText =
            typeof raw.status === 'string' && raw.status.trim()
              ? raw.status.trim()
              : typeof raw.financial_status === 'string' && raw.financial_status.trim()
                ? raw.financial_status.trim()
                : 'completed';
          const financialStatus = typeof raw.financial_status === 'string' ? raw.financial_status.trim() : '';

          if (
            (raw.cancelled_on !== null && raw.cancelled_on !== undefined && raw.cancelled_on !== '') ||
            isCancelledStatusLabel(statusText) ||
            isCancelledStatusLabel(financialStatus)
          ) {
            skippedOrderCount += 1;
            continue;
          }

          const parsedOrderDate =
            normalizePosDateToUtc7(raw.created_on) ?? normalizePosDateToUtc7(raw.completed_on);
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

          assertOrderCurrencyMatches(raw, currencyCode, orderId, 'sapo');

          const discountDec = parseExactDecimal(raw.total_discounts, 'total_discounts', 'sapo');
          const refundDec =
            raw.refund_amount !== undefined && raw.refund_amount !== null
              ? parseExactDecimal(raw.refund_amount, 'refund_amount', 'sapo')
              : sumRefundAmounts(raw.refunds, 'sapo');
          const buyerShippingDec =
            raw.total_shipping_price !== undefined && raw.total_shipping_price !== null
              ? parseExactDecimal(raw.total_shipping_price, 'total_shipping_price', 'sapo')
              : sumNestedLineAmounts(raw.shipping_lines, ['price'], 'shipping_lines.price', 'sapo');
          const taxDec = parseExactDecimal(raw.total_tax, 'total_tax', 'sapo');
          const hasLineItemsPrice = raw.total_line_items_price !== undefined && raw.total_line_items_price !== null;
          if (hasLineItemsPrice && taxDec.value !== 0n) {
            nonZeroTaxWithLineItemsCount += 1;
          }
          const totalLineItemsDec = hasLineItemsPrice
            ? parseExactDecimal(raw.total_line_items_price, 'total_line_items_price', 'sapo')
            : decimalAdd(
                decimalSub(
                  decimalSub(parseExactDecimal(raw.total_price, 'total_price', 'sapo'), buyerShippingDec),
                  taxDec,
                ),
                discountDec,
              );

          const returnsAndDiscountsDec = decimalAdd(discountDec, refundDec);
          const netRevDec = decimalSub(totalLineItemsDec, returnsAndDiscountsDec);

          // In Sapo REST API, shipping_lines[].price is buyer-paid; only seller-borne shipping deducts from payout.
          const sellerShippingDec = parseExactDecimal(
            raw.seller_shipping_fee ?? raw.shipping_fee_seller,
            'seller_shipping_fee',
            'sapo',
          );

          const platformFeeDec =
            raw.platform_fee !== undefined && raw.platform_fee !== null
              ? parseExactDecimal(raw.platform_fee, 'platform_fee', 'sapo')
              : raw.payment_gateway_fee !== undefined && raw.payment_gateway_fee !== null
                ? parseExactDecimal(raw.payment_gateway_fee, 'payment_gateway_fee', 'sapo')
                : parseExactDecimal(raw.total_fee, 'total_fee', 'sapo');

          const netPayoutDec =
            raw.net_payout !== undefined && raw.net_payout !== null
              ? parseExactDecimal(raw.net_payout, 'net_payout', 'sapo')
              : decimalSub(decimalSub(netRevDec, platformFeeDec), sellerShippingDec);

          const paymentMethod =
            typeof raw.gateway === 'string' && raw.gateway.trim()
              ? raw.gateway.trim()
              : Array.isArray(raw.payment_gateway_names) && typeof raw.payment_gateway_names[0] === 'string'
                ? raw.payment_gateway_names[0].trim()
                : undefined;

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
              ? decimalSub(parseExactDecimal(raw.total_price, 'total_price', 'sapo'), refundDec)
              : decimalAdd(decimalAdd(netRevDec, buyerShippingDec), taxDec);
          if (!hasExplicitCod && !hasOutstanding && isPartiallyPaid && paymentMethod && isCodPaymentLabel(paymentMethod)) {
            partiallyPaidWithoutOutstandingCount += 1;
          }
          const outstandingDec = hasOutstanding
            ? parseExactDecimal(raw.total_outstanding, 'total_outstanding', 'sapo')
            : isPaid || isPartiallyPaid
              ? decimalZero()
              : buyerGrossTotalDec;
          const codDec = hasExplicitCod
            ? parseExactDecimal(raw.cod_amount, 'cod_amount', 'sapo')
            : paymentMethod && isCodPaymentLabel(paymentMethod)
              ? outstandingDec.value > 0n
                ? outstandingDec
                : decimalZero()
              : decimalZero();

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
          warnings.push(`Sapo sync reached maxPages=${maxPages}; additional orders may remain unfetched.`);
        }
      }

      if (duplicateOrderCount > 0) {
        warnings.push(`Skipped ${duplicateOrderCount} duplicate Sapo order(s) across pages.`);
      }
      if (missingDateCount > 0) {
        warnings.push(
          `Encountered ${missingDateCount} Sapo order(s) with missing or invalid dates (${outOfPeriodPolicy === 'reject' ? 'skipped' : 'assigned period start date'}).`,
        );
      }
      if (nonZeroTaxWithLineItemsCount > 0) {
        warnings.push(
          `Found ${nonZeroTaxWithLineItemsCount} Sapo order(s) with non-zero total_tax and total_line_items_price; verify whether prices are VAT-inclusive before posting revenue.`,
        );
      }
      if (partiallyPaidWithoutOutstandingCount > 0) {
        warnings.push(
          `Found ${partiallyPaidWithoutOutstandingCount} partially_paid Sapo COD order(s) without total_outstanding or cod_amount; COD was left at 0.00 pending verification.`,
        );
      }

      return finalizePosSyncResult({
        scope,
        platform: 'sapo',
        pagesFetched,
        truncated,
        skippedOrderCount,
        orders,
        currencyCode,
        sourceDocumentId: buildPosSourceDocumentId('sapo', scope, input.sourceDocumentId),
        syncedAt: input.syncedAt ?? cfg.now().toISOString(),
        warnings,
      });
    },
  };
}
