// SPDX-License-Identifier: AGPL-3.0-only
// Read-only KiotViet Open API adapter (https://public.kiotapi.com/invoices, OAuth https://id.kiotviet.vn/connect/token
// with read-only PublicApi.Access scope). Never mutates inventory or orders; drops buyer PII at the edge (Refs #13903).
import { requestSignal, type Fetch } from '../oauth.ts';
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
  KIOTVIET_DEFAULT_API_BASE_URL,
  KIOTVIET_DEFAULT_AUTH_TOKEN_URL,
  KIOTVIET_READ_ONLY_SCOPE,
  mapErrorToTestState,
  MAX_POS_MAX_PAGES,
  MAX_POS_PAGE_SIZE,
  normalizeExpectedCurrency,
  normalizePosDateToUtc7,
  parseExactDecimal,
  PosConnectorError,
  readBoundedResponseText,
  resolvePeriodDateBounds,
  scrubPosErrorMessage,
  validatePosCredentials,
  type ExactDecimal,
  type KiotVietCredentials,
  type PosApiConnector,
  type PosApiConnectorOptions,
  type PosConnectionTestResult,
  type PosCredentials,
  type PosNormalizedOrderRow,
  type PosSyncInput,
  type PosSyncResult,
} from './shared.ts';

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = `${error.name} ${error.message}`.toLowerCase();
  if (msg.includes('redirect')) return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message.toLowerCase().includes('redirect');
}

async function exchangeKiotVietOAuthToken(params: {
  readonly credentials: KiotVietCredentials;
  readonly fetchImpl: Fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}): Promise<string> {
  const { credentials, fetchImpl, timeoutMs, maxResponseBytes } = params;
  if (credentials.clientId && credentials.clientSecret) {
    // Prefer client_credentials exchange when renewal credentials are present so expired tokens never block sync.
  } else if (credentials.accessToken) {
    return credentials.accessToken;
  } else {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      'KiotViet requires either accessToken or both clientId and clientSecret.',
      { status: 400, platform: 'kiotviet' },
    );
  }
  if (!credentials.clientId || !credentials.clientSecret) {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      'KiotViet requires either accessToken or both clientId and clientSecret.',
      { status: 400, platform: 'kiotviet' },
    );
  }

  const tokenUrl = assertAllowedPosApiUrl(
    'kiotviet',
    credentials.authTokenUrl ?? KIOTVIET_DEFAULT_AUTH_TOKEN_URL,
    { purpose: 'oauth' },
  );
  if (tokenUrl.pathname !== '/connect/token' || tokenUrl.search !== '' || tokenUrl.hash !== '') {
    throw new PosConnectorError(
      'POS_HOST_NOT_ALLOWED',
      'KiotViet OAuth token endpoint must be exactly https://id.kiotviet.vn/connect/token without query or fragment.',
      { status: 403, platform: 'kiotviet' },
    );
  }

  const secretsToScrub = [credentials.clientId, credentials.clientSecret];
  const formBody = new URLSearchParams({
    scopes: KIOTVIET_READ_ONLY_SCOPE,
    grant_type: 'client_credentials',
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let rawText: string;
  try {
    response = await fetchImpl(tokenUrl.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: formBody.toString(),
      redirect: 'error',
      signal: requestSignal(controller.signal),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new PosConnectorError(
        'POS_REDIRECT_BLOCKED',
        `KiotViet OAuth redirect (HTTP ${response.status}) was blocked.`,
        { status: 502, platform: 'kiotviet' },
      );
    }

    rawText = await readBoundedResponseText(response, maxResponseBytes, 'kiotviet');
  } catch (error) {
    if (error instanceof PosConnectorError) throw error;
    if (isRedirectFetchError(error)) {
      throw new PosConnectorError('POS_REDIRECT_BLOCKED', 'KiotViet OAuth redirect was blocked.', {
        status: 502,
        platform: 'kiotviet',
      });
    }
    const isAbort = error instanceof Error && error.name === 'AbortError';
    if (isAbort || controller.signal.aborted) {
      throw new PosConnectorError(
        'POS_REQUEST_TIMEOUT',
        `KiotViet OAuth token request timed out after ${timeoutMs}ms.`,
        { status: 504, platform: 'kiotviet', retryable: true },
      );
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new PosConnectorError(
      'POS_UPSTREAM_ERROR',
      scrubPosErrorMessage(`KiotViet OAuth request failed: ${rawMsg}`, secretsToScrub),
      { status: 502, platform: 'kiotviet', retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const isTransient = response.status === 429 || response.status >= 500;
    throw new PosConnectorError(
      isTransient ? 'POS_UPSTREAM_ERROR' : 'POS_AUTH_FAILED',
      scrubPosErrorMessage(
        `KiotViet OAuth token exchange failed (HTTP ${response.status}).`,
        secretsToScrub,
      ),
      { status: isTransient ? 502 : 401, platform: 'kiotviet', retryable: isTransient },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      'KiotViet OAuth token response was not valid JSON.',
      { status: 502, platform: 'kiotviet' },
    );
  }

  if (!isObjectRecord(parsed) || typeof parsed.access_token !== 'string' || !parsed.access_token.trim()) {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      'KiotViet OAuth token response is missing access_token.',
      { status: 502, platform: 'kiotviet' },
    );
  }

  return parsed.access_token.trim();
}

export function createKiotVietConnector(options: PosApiConnectorOptions = {}): PosApiConnector {
  const cfg = buildConnectorBaseConfig(options);

  return {
    platform: 'kiotviet',
    provider: 'pos_kiotviet',

    async testConnection(credentials: PosCredentials): Promise<PosConnectionTestResult> {
      const checkedAt = cfg.now().toISOString();
      try {
        const validated = validatePosCredentials(credentials);
        if (validated.platform !== 'kiotviet') {
          throw new PosConnectorError(
            'POS_INVALID_CREDENTIALS',
            `Expected kiotviet credentials, got ${validated.platform}.`,
            { status: 400, platform: 'kiotviet' },
          );
        }
        const baseOrigin = assertAllowedPosApiUrl(
          'kiotviet',
          validated.apiBaseUrl ?? KIOTVIET_DEFAULT_API_BASE_URL,
          { purpose: 'api' },
        ).origin;
        const accessToken = await exchangeKiotVietOAuthToken({
          credentials: validated,
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
        });
        const url = new URL('/invoices', baseOrigin);
        url.searchParams.set('pageSize', '1');
        url.searchParams.set('currentItem', '0');
        const payload = await executePinnedGetJson({
          platform: 'kiotviet',
          url: url.toString(),
          headers: {
            Retailer: validated.retailer,
            Authorization: `Bearer ${accessToken}`,
          },
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          secretsToScrub: [accessToken, validated.clientId, validated.clientSecret],
        });
        if (!Array.isArray(payload.data)) {
          return { state: 'invalid_response', platform: 'kiotviet', checkedAt, errorCode: 'POS_INVALID_RESPONSE' };
        }
        return { state: 'works', platform: 'kiotviet', checkedAt };
      } catch (error) {
        const mapped = mapErrorToTestState(error);
        return {
          state: mapped.state,
          platform: 'kiotviet',
          checkedAt,
          ...(mapped.errorCode ? { errorCode: mapped.errorCode } : {}),
        };
      }
    },

    async syncPeriod(input: PosSyncInput): Promise<PosSyncResult> {
      const scope = assertPosScope(input.scope);
      const validated = validatePosCredentials(input.credentials);
      if (validated.platform !== 'kiotviet') {
        throw new PosConnectorError(
          'POS_INVALID_CREDENTIALS',
          `Expected kiotviet credentials, got ${validated.platform}.`,
          { status: 400, platform: 'kiotviet' },
        );
      }

      const pageSize = clampBoundedInt(input.pageSize, DEFAULT_POS_PAGE_SIZE, 1, MAX_POS_PAGE_SIZE);
      const maxPages = clampBoundedInt(input.maxPages, DEFAULT_POS_MAX_PAGES, 1, MAX_POS_MAX_PAGES);
      const currencyCode = normalizeExpectedCurrency(input.currencyCode, 'kiotviet');
      const outOfPeriodPolicy = input.outOfPeriodPolicy ?? 'reject';
      const bounds = resolvePeriodDateBounds(scope.periodYm);
      const baseOrigin = assertAllowedPosApiUrl(
        'kiotviet',
        validated.apiBaseUrl ?? KIOTVIET_DEFAULT_API_BASE_URL,
        { purpose: 'api' },
      ).origin;

      const accessToken = await exchangeKiotVietOAuthToken({
        credentials: validated,
        fetchImpl: cfg.fetchImpl,
        timeoutMs: cfg.timeoutMs,
        maxResponseBytes: cfg.maxResponseBytes,
      });
      const secretsToScrub = [accessToken, validated.clientId, validated.clientSecret];

      const orders: PosNormalizedOrderRow[] = [];
      const seenOrderIds = new Set<string>();
      const warnings: string[] = [];
      let pagesFetched = 0;
      let skippedOrderCount = 0;
      let duplicateOrderCount = 0;
      let missingDateCount = 0;
      let truncated = false;
      let currentItem = 0;

      for (let page = 1; page <= maxPages; page += 1) {
        const url = new URL('/invoices', baseOrigin);
        url.searchParams.set('pageSize', String(pageSize));
        url.searchParams.set('currentItem', String(currentItem));
        url.searchParams.set('fromPurchaseDate', bounds.startIsoUtc7);
        url.searchParams.set('toPurchaseDate', bounds.endIsoUtc7);
        url.searchParams.set('includePayment', 'true');
        url.searchParams.set('includeOrderDelivery', 'true');
        url.searchParams.set('orderBy', 'id');
        url.searchParams.set('orderDirection', 'Asc');

        const payload = await executePinnedGetJson({
          platform: 'kiotviet',
          url: url.toString(),
          headers: {
            Retailer: validated.retailer,
            Authorization: `Bearer ${accessToken}`,
          },
          fetchImpl: cfg.fetchImpl,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: cfg.maxResponseBytes,
          secretsToScrub,
        });
        pagesFetched += 1;

        const pageItems = payload.data;
        if (!Array.isArray(pageItems)) {
          throw new PosConnectorError(
            'POS_INVALID_RESPONSE',
            'KiotViet /invoices response is missing the data array.',
            { status: 502, platform: 'kiotviet' },
          );
        }

        const totalAvailable =
          typeof payload.total === 'number' && Number.isFinite(payload.total) && payload.total >= 0
            ? Math.trunc(payload.total)
            : undefined;

        for (const raw of pageItems) {
          if (!isObjectRecord(raw)) continue;
          const orderId =
            typeof raw.code === 'string' && raw.code.trim()
              ? raw.code.trim()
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

          const numericStatus = typeof raw.status === 'number' ? raw.status : undefined;
          const statusValue =
            typeof raw.statusValue === 'string' && raw.statusValue.trim()
              ? raw.statusValue.trim()
              : numericStatus !== undefined
                ? String(numericStatus)
                : 'completed';

          if (numericStatus === 2 || numericStatus === 5 || isCancelledStatusLabel(statusValue)) {
            skippedOrderCount += 1;
            continue;
          }

          const parsedOrderDate =
            normalizePosDateToUtc7(raw.purchaseDate) ?? normalizePosDateToUtc7(raw.createdDate);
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

          assertOrderCurrencyMatches(raw, currencyCode, orderId, 'kiotviet');

          const discountDec = parseExactDecimal(raw.discount, 'discount', 'kiotviet');
          const returnDec = parseExactDecimal(raw.returnTotal ?? raw.refundAmount, 'returnTotal', 'kiotviet');
          const hasSubTotal = raw.subTotal !== undefined && raw.subTotal !== null;
          const totalDec = parseExactDecimal(raw.total, 'total', 'kiotviet');

          let grossDec: ExactDecimal;
          let netRevDec: ExactDecimal;
          if (hasSubTotal) {
            grossDec = parseExactDecimal(raw.subTotal, 'subTotal', 'kiotviet');
            netRevDec = decimalSub(decimalSub(grossDec, discountDec), returnDec);
          } else {
            netRevDec = decimalSub(totalDec, returnDec);
            grossDec = decimalAdd(totalDec, discountDec);
          }
          const returnsAndDiscountsDec = decimalAdd(discountDec, returnDec);

          const delivery = isObjectRecord(raw.invoiceDelivery) ? raw.invoiceDelivery : null;
          const shippingDec =
            raw.shippingFee !== undefined && raw.shippingFee !== null
              ? parseExactDecimal(raw.shippingFee, 'shippingFee', 'kiotviet')
              : delivery
                ? parseExactDecimal(delivery.price, 'invoiceDelivery.price', 'kiotviet')
                : decimalZero();

          const platformFeeDec =
            raw.platformFee !== undefined && raw.platformFee !== null
              ? parseExactDecimal(raw.platformFee, 'platformFee', 'kiotviet')
              : parseExactDecimal(raw.serviceFee, 'serviceFee', 'kiotviet');

          // Always derive netPayout from net revenue less platform and shipping fees;
          // KiotViet totalPayment is customer cash collected so far, not net settlement payout.
          const netPayoutDec = decimalSub(decimalSub(netRevDec, platformFeeDec), shippingDec);
          const hasTotalPayment = raw.totalPayment !== undefined && raw.totalPayment !== null;
          const customerPaidDec = hasTotalPayment
            ? parseExactDecimal(raw.totalPayment, 'totalPayment', 'kiotviet')
            : undefined;

          const payments = Array.isArray(raw.payments) ? raw.payments : [];
          const paymentMethods = payments
            .filter(isObjectRecord)
            .map((p) => (typeof p.method === 'string' ? p.method.trim() : ''))
            .filter(Boolean);
          const paymentMethod = paymentMethods[0];
          const hasCodPayment = paymentMethods.some((m) => isCodPaymentLabel(m));

          const explicitCod = delivery?.priceCod ?? raw.codAmount;
          const buyerShippingDec = delivery
            ? parseExactDecimal(delivery.price, 'invoiceDelivery.price', 'kiotviet')
            : decimalZero();
          const buyerTotalDec = decimalAdd(netRevDec, buyerShippingDec);
          const outstandingDec = customerPaidDec
            ? decimalSub(buyerTotalDec, customerPaidDec)
            : buyerTotalDec;
          const codDec =
            explicitCod !== undefined && explicitCod !== null
              ? parseExactDecimal(explicitCod, 'priceCod', 'kiotviet')
              : hasCodPayment
                ? outstandingDec.value > 0n
                  ? outstandingDec
                  : decimalZero()
                : decimalZero();

          const invoiceNumber =
            typeof raw.eInvoiceCode === 'string' && raw.eInvoiceCode.trim()
              ? raw.eInvoiceCode.trim()
              : undefined;

          orders.push({
            orderId,
            orderDate,
            status: statusValue,
            grossRevenue: formatExactDecimal2(grossDec),
            returnsAndDiscounts: formatExactDecimal2(returnsAndDiscountsDec),
            netRevenue: formatExactDecimal2(netRevDec),
            platformFees: formatExactDecimal2(platformFeeDec),
            shippingFees: formatExactDecimal2(shippingDec),
            netPayout: formatExactDecimal2(netPayoutDec),
            codAmount: formatExactDecimal2(codDec),
            ...(customerPaidDec !== undefined ? { customerPaidAmount: formatExactDecimal2(customerPaidDec) } : {}),
            ...(paymentMethod ? { paymentMethod } : {}),
            ...(invoiceNumber ? { invoiceNumber } : {}),
          });
        }

        currentItem += pageItems.length;
        if (totalAvailable !== undefined) {
          if (currentItem >= totalAvailable) break;
          if (pageItems.length === 0) {
            truncated = true;
            warnings.push(
              `KiotViet sync received empty page at offset=${currentItem} before reaching total=${totalAvailable}.`,
            );
            break;
          }
        } else if (pageItems.length === 0 || pageItems.length < pageSize) {
          break;
        }
        if (page === maxPages) {
          truncated = true;
          warnings.push(`KiotViet sync reached maxPages=${maxPages}; additional invoices may remain unfetched.`);
        }
      }

      if (duplicateOrderCount > 0) {
        warnings.push(`Skipped ${duplicateOrderCount} duplicate KiotViet invoice(s) across pages.`);
      }
      if (missingDateCount > 0) {
        warnings.push(
          `Encountered ${missingDateCount} KiotViet invoice(s) with missing or invalid dates (${outOfPeriodPolicy === 'reject' ? 'skipped' : 'assigned period start date'}).`,
        );
      }

      return finalizePosSyncResult({
        scope,
        platform: 'kiotviet',
        pagesFetched,
        truncated,
        skippedOrderCount,
        orders,
        currencyCode,
        sourceDocumentId: buildPosSourceDocumentId('kiotviet', scope, input.sourceDocumentId),
        syncedAt: input.syncedAt ?? cfg.now().toISOString(),
        warnings,
      });
    },
  };
}
