// SPDX-License-Identifier: AGPL-3.0-only
// Read-only pull adapters for the 4 major Vietnamese e-invoice providers (Wave 32-1, #13399):
// Viettel S-Invoice, VNPT Invoice, Bkav eHoadon, and EasyInvoice.
// Strictly read-only (zero outbound issuance, signing, cancellation, adjustment, or replacement endpoints).
// All monetary fields stay exact decimal strings; JS numbers are never used for amounts.
import {
  DEFAULT_PULL_MAX_BYTES,
  DEFAULT_PULL_PAGE_SIZE,
  DEFAULT_PULL_TIMEOUT_MS,
  EINVOICE_PULL_HOST_ALLOWLISTS,
  EInvoicePullSecurityError,
  MAX_PULL_PAGES,
  MAX_PULL_PAGE_SIZE,
  MAX_PULL_TIMEOUT_MS,
  assertAllowedPullUrl,
  assertFixtureAllowed,
  mapProviderLifecycleStatus,
  openPullCredential,
  sha256Hex,
  type EInvoicePullCredentialInput,
  type EInvoicePullItem,
  type EInvoicePullListQuery,
  type EInvoicePullListResult,
  type EInvoicePullProvider,
  type EInvoicePullProviderId,
  type EInvoicePullTransport,
  type EInvoicePullXmlQuery,
  type EInvoicePullXmlResult,
} from './pull-port.ts';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

const DECIMAL_STR = /^-?(?:0|[1-9]\d{0,18})(?:\.\d{1,6})?$/;

function toExactDecimalString(raw: unknown, required = true): string {
  if (raw === null || raw === undefined || raw === '') {
    if (!required) return '0';
    throw new EInvoicePullSecurityError('invalid_amount', 'Missing required monetary amount');
  }
  if (typeof raw === 'bigint') {
    const text = raw.toString();
    if (!DECIMAL_STR.test(text)) {
      throw new EInvoicePullSecurityError('invalid_amount', 'Invalid monetary decimal string');
    }
    return text;
  }
  if (typeof raw !== 'string') {
    // Strictly reject JS numbers because JSON.parse may already have lost precision before this function runs.
    throw new EInvoicePullSecurityError('invalid_amount', 'Monetary amount must be an exact decimal string');
  }
  const text = raw.trim();
  if (!DECIMAL_STR.test(text)) {
    throw new EInvoicePullSecurityError('invalid_amount', 'Invalid monetary decimal string');
  }
  return text;
}

function asText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

function resolveCredentialJson(
  provider: EInvoicePullProviderId,
  credential: EInvoicePullCredentialInput,
): Obj {
  let secretText: string;
  if (typeof credential === 'string') {
    secretText = credential;
  } else {
    if (credential.scope.provider !== provider) {
      throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Credential scope provider mismatch');
    }
    secretText = openPullCredential(credential.envelope, credential.key, credential.scope);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(secretText);
  } catch {
    throw new EInvoicePullSecurityError('credentials', 'Provider credential is not valid JSON');
  }
  if (!isObj(parsed)) {
    throw new EInvoicePullSecurityError('credentials', 'Provider credential must be an object');
  }
  return parsed;
}

function requiredCredField(creds: Obj, key: string): string {
  const value = creds[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EInvoicePullSecurityError('credentials', 'Missing required credential field');
  }
  return value.trim();
}

function boundedTimeout(requested?: number): number {
  const value = requested ?? DEFAULT_PULL_TIMEOUT_MS;
  if (!Number.isFinite(value) || value < 1) return DEFAULT_PULL_TIMEOUT_MS;
  return Math.min(Math.floor(value), MAX_PULL_TIMEOUT_MS);
}

function boundedPageSize(requested?: number): number {
  const value = requested ?? DEFAULT_PULL_PAGE_SIZE;
  if (!Number.isFinite(value) || value < 1) return DEFAULT_PULL_PAGE_SIZE;
  return Math.min(Math.floor(value), MAX_PULL_PAGE_SIZE);
}

function boundedMaxPages(requested?: number): number {
  const value = requested ?? MAX_PULL_PAGES;
  if (!Number.isFinite(value) || value < 1) return MAX_PULL_PAGES;
  return Math.min(Math.floor(value), MAX_PULL_PAGES);
}

function assertIsoDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new EInvoicePullSecurityError('unavailable', 'Date filter must use YYYY-MM-DD');
  }
  return value;
}

function validateXmlBytes(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.byteLength === 0) {
    throw new EInvoicePullSecurityError('xml_rejected', 'Empty XML payload');
  }
  if (bytes.byteLength > maxBytes) {
    throw new EInvoicePullSecurityError('response_too_large', 'XML payload exceeds byte limit');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '').trim();
  } catch {
    throw new EInvoicePullSecurityError('xml_rejected', 'XML payload is not valid UTF-8');
  }
  if (!text.startsWith('<')) {
    throw new EInvoicePullSecurityError('xml_rejected', 'Payload is not XML');
  }
  // Reject DOCTYPE / ENTITY declarations to block XXE and entity-expansion payloads before parsing.
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new EInvoicePullSecurityError('xml_rejected', 'XML DTD and entity declarations are forbidden');
  }
  // Strip optional XML declaration and verify a matching root element (rejects HTML error pages and truncated XML).
  const body = text.replace(/^<\?xml[^?]*\?>\s*/i, '');
  const rootMatch = /^<([A-Za-z_][A-Za-z0-9_.:-]*)[\s/>]/.exec(body);
  if (!rootMatch || !rootMatch[1]) {
    throw new EInvoicePullSecurityError('xml_rejected', 'Missing XML root element');
  }
  const rootTag = rootMatch[1];
  if (rootTag.toLowerCase() === 'html') {
    throw new EInvoicePullSecurityError('xml_rejected', 'HTML response rejected as XML');
  }
  const escapedTag = rootTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const closedRoot = new RegExp(`</${escapedTag}\\s*>$`).test(body) || /^<[A-Za-z_][A-Za-z0-9_.:-]*\b[^>]*\/>$/.test(body);
  if (!closedRoot) {
    throw new EInvoicePullSecurityError('xml_rejected', 'Truncated or mismatched XML root element');
  }
  return new Uint8Array(bytes);
}

function decodeXmlContent(raw: string, maxBytes: number): Uint8Array {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('<') || trimmed.startsWith('\uFEFF<')) {
    // Encode original string untouched so BOM and trailing whitespace stay intact for SHA-256 verification.
    return validateXmlBytes(new TextEncoder().encode(raw), maxBytes);
  }
  // Base64-encoded XML payload returned by several VN provider APIs.
  const decoded = new Uint8Array(Buffer.from(raw.trim(), 'base64'));
  return validateXmlBytes(decoded, maxBytes);
}

function parseJsonBody(bytes: Uint8Array, maxBytes: number): unknown {
  if (bytes.byteLength > maxBytes) {
    throw new EInvoicePullSecurityError('response_too_large', 'Response exceeds byte limit');
  }
  try {
    return JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } catch {
    throw new EInvoicePullSecurityError('unavailable', 'Provider returned invalid JSON');
  }
}

async function performGuardedCall(
  provider: EInvoicePullProviderId,
  transport: EInvoicePullTransport,
  params: {
    method: 'GET' | 'POST';
    url: string;
    headers: Readonly<Record<string, string>>;
    body: string | null;
    timeoutMs: number;
    maxBytes: number;
  },
): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: Uint8Array }> {
  const validatedUrl = assertAllowedPullUrl(provider, params.url);
  let res;
  try {
    res = await transport({
      method: params.method,
      url: validatedUrl.toString(),
      headers: params.headers,
      body: params.body,
      redirect: 'manual',
      timeoutMs: params.timeoutMs,
      maxBytes: params.maxBytes,
    });
  } catch (err) {
    if (err instanceof EInvoicePullSecurityError) throw err;
    throw new EInvoicePullSecurityError('unavailable', 'Provider transport failed');
  }
  if (res.status >= 300 && res.status < 400) {
    throw new EInvoicePullSecurityError('redirect_blocked', 'Redirects are forbidden for e-invoice pull');
  }
  if (res.body.byteLength > params.maxBytes) {
    throw new EInvoicePullSecurityError('response_too_large', 'Response exceeds byte limit');
  }
  if (res.status === 401 || res.status === 403) {
    throw new EInvoicePullSecurityError('credentials', 'Provider rejected credentials');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new EInvoicePullSecurityError('unavailable', 'Provider returned non-success HTTP status');
  }
  return res;
}

export interface PullFixtureRecord extends EInvoicePullItem {
  readonly xml: string;
}

export interface EInvoicePullAdapterOptions {
  readonly mode?: 'live' | 'fixture';
  readonly isProduction?: boolean;
  readonly transport?: EInvoicePullTransport;
  readonly baseUrl?: string;
  readonly maxBytes?: number;
  readonly fixtures?: readonly PullFixtureRecord[];
}

interface ProviderSpec {
  readonly id: EInvoicePullProviderId;
  readonly defaultBaseUrl: string;
  buildListRequest(params: {
    baseUrl: string;
    creds: Obj;
    query: EInvoicePullListQuery;
    page: number;
    pageSize: number;
    cursor: string | null;
  }): { method: 'GET' | 'POST'; url: string; headers: Readonly<Record<string, string>>; body: string | null };
  parseListPage(provider: EInvoicePullProviderId, json: unknown, page: number, pageSize: number): {
    items: EInvoicePullItem[];
    nextCursor: string | null;
    hasMore: boolean;
  };
  buildXmlRequest(params: {
    baseUrl: string;
    creds: Obj;
    query: EInvoicePullXmlQuery;
  }): { method: 'GET' | 'POST'; url: string; headers: Readonly<Record<string, string>>; body: string | null };
  readXmlEnvelope(body: Uint8Array, headers: Readonly<Record<string, string>>, maxBytes: number): Uint8Array;
}

function parseNormalizedItem(provider: EInvoicePullProviderId, raw: Obj, map: {
  ref: string[];
  sellerTaxCode: string[];
  buyerTaxCode: string[];
  templateNo: string[];
  symbol: string[];
  number: string[];
  issueDate: string[];
  currency: string[];
  subtotal: string[];
  vatAmount: string[];
  total: string[];
  status: string[];
}): EInvoicePullItem {
  const first = (keys: string[]): unknown => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k];
    }
    return undefined;
  };
  const providerRef = asText(first(map.ref));
  const sellerTaxCode = asText(first(map.sellerTaxCode));
  const symbol = asText(first(map.symbol));
  const number = asText(first(map.number));
  const issueDateRaw = asText(first(map.issueDate));
  if (!providerRef || !sellerTaxCode || !symbol || !number || !issueDateRaw) {
    throw new EInvoicePullSecurityError('unavailable', 'Provider invoice record is missing required identifiers');
  }
  const issueDate = issueDateRaw.slice(0, 10);
  const rawStatusVal = first(map.status);
  const rawStatus = asText(rawStatusVal);
  return {
    provider,
    providerRef,
    sellerTaxCode,
    buyerTaxCode: asText(first(map.buyerTaxCode)),
    templateNo: asText(first(map.templateNo)),
    symbol,
    number,
    issueDate,
    currency: (asText(first(map.currency)) ?? 'VND').toUpperCase(),
    subtotal: toExactDecimalString(first(map.subtotal), false),
    vatAmount: toExactDecimalString(first(map.vatAmount), false),
    total: toExactDecimalString(first(map.total), true),
    status: mapProviderLifecycleStatus(provider, rawStatusVal as string | number | null | undefined),
    rawStatus,
  };
}

function extractXmlFromJsonOrRaw(
  body: Uint8Array,
  headers: Readonly<Record<string, string>>,
  maxBytes: number,
  fieldNames: readonly string[],
): Uint8Array {
  const contentType = (headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('xml')) {
    return validateXmlBytes(body, maxBytes);
  }
  const text = new TextDecoder('utf-8').decode(body).trimStart();
  if (text.startsWith('<')) {
    return validateXmlBytes(body, maxBytes);
  }
  const parsed = parseJsonBody(body, maxBytes);
  if (isObj(parsed)) {
    for (const key of fieldNames) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim() !== '') {
        return decodeXmlContent(value, maxBytes);
      }
    }
    const nested = parsed.data;
    if (isObj(nested)) {
      for (const key of fieldNames) {
        const value = nested[key];
        if (typeof value === 'string' && value.trim() !== '') {
          return decodeXmlContent(value, maxBytes);
        }
      }
    }
  }
  throw new EInvoicePullSecurityError('xml_rejected', 'Provider XML response did not contain XML bytes');
}

const VIETTEL_SPEC: ProviderSpec = {
  id: 'viettel_sinvoice',
  defaultBaseUrl: 'https://api-vinvoice.viettel.vn',
  buildListRequest({ baseUrl, creds, query, page, pageSize, cursor }) {
    const token = requiredCredField(creds, 'accessToken');
    const url = `${baseUrl}/services/einvoiceapplication/api/InvoiceAPI/InvoiceUtilsWS/getInvoices`;
    return {
      method: 'POST',
      url,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        startDate: query.fromDate,
        endDate: query.toDate,
        rowPerPage: pageSize,
        pageNum: page,
        ...(cursor ? { cursor } : {}),
        direction: query.direction ?? 'purchase',
      }),
    };
  },
  parseListPage(provider, json, page, pageSize) {
    if (!isObj(json)) throw new EInvoicePullSecurityError('unavailable', 'Unexpected Viettel response shape');
    if (json.success === false || (typeof json.errorCode === 'string' && json.errorCode.trim() !== '')) {
      throw new EInvoicePullSecurityError('unavailable', 'Viettel returned an error response');
    }
    const rawRows = Array.isArray(json.invoices) ? json.invoices : Array.isArray(json.data) ? json.data : null;
    if (rawRows === null) {
      throw new EInvoicePullSecurityError('unavailable', 'Viettel response missing invoices array');
    }
    const items = rawRows.filter(isObj).map((r) =>
      parseNormalizedItem(provider, r, {
        ref: ['invoiceId', 'transactionUuid', 'id'],
        sellerTaxCode: ['supplierTaxCode', 'sellerTaxCode'],
        buyerTaxCode: ['buyerTaxCode'],
        templateNo: ['templateCode', 'templateNo'],
        symbol: ['invoiceSeri', 'invoiceSeries', 'symbol'],
        number: ['invoiceNo', 'invoiceNumber', 'number'],
        issueDate: ['issueDate', 'invoiceIssuedDate'],
        currency: ['currency', 'currencyCode'],
        subtotal: ['totalBeforeTax', 'subtotal'],
        vatAmount: ['taxAmount', 'vatAmount'],
        total: ['total', 'totalAfterTax'],
        status: ['invoiceStatus', 'status', 'statusLabel'],
      }),
    );
    const nextCursor = asText(json.nextCursor);
    const parsedTotalRows =
      typeof json.totalRows === 'number' && Number.isFinite(json.totalRows) && json.totalRows >= 0
        ? json.totalRows
        : typeof json.totalRows === 'string' && /^\d+$/.test(json.totalRows.trim())
          ? Number.parseInt(json.totalRows.trim(), 10)
          : null;
    const totalRows = parsedTotalRows !== null && Number.isSafeInteger(parsedTotalRows) ? parsedTotalRows : null;
    const hasMore =
      json.hasMore === true ||
      nextCursor !== null ||
      json.hasNext === true ||
      (totalRows !== null && page * pageSize < totalRows);
    return { items, nextCursor, hasMore };
  },
  buildXmlRequest({ baseUrl, creds, query }) {
    const token = requiredCredField(creds, 'accessToken');
    const params = new URLSearchParams({
      supplierTaxCode: query.sellerTaxCode,
      invoiceNo: query.number ?? query.providerRef,
      fileType: 'XML',
    });
    return {
      method: 'GET',
      url: `${baseUrl}/services/einvoiceapplication/api/InvoiceAPI/InvoiceUtilsWS/getInvoiceRepresentationFile?${params.toString()}`,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, application/xml' },
      body: null,
    };
  },
  readXmlEnvelope(body, headers, maxBytes) {
    return extractXmlFromJsonOrRaw(body, headers, maxBytes, ['fileToBytes', 'xml', 'xmlBase64']);
  },
};

const VNPT_SPEC: ProviderSpec = {
  id: 'vnpt_invoice',
  defaultBaseUrl: 'https://api.vnpt-invoice.com.vn',
  buildListRequest({ baseUrl, creds, query, page, pageSize, cursor }) {
    const apiKey = requiredCredField(creds, 'apiKey');
    const url = `${baseUrl}/api/v1/readonly/invoices`;
    return {
      method: 'POST',
      url,
      headers: {
        'x-api-key': apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        fromDate: query.fromDate,
        toDate: query.toDate,
        page,
        pageSize,
        ...(cursor ? { cursor } : {}),
        direction: query.direction ?? 'purchase',
      }),
    };
  },
  parseListPage(provider, json) {
    if (!isObj(json)) throw new EInvoicePullSecurityError('unavailable', 'Unexpected VNPT response shape');
    if (json.success === false || (typeof json.errorCode === 'string' && json.errorCode.trim() !== '')) {
      throw new EInvoicePullSecurityError('unavailable', 'VNPT returned an error response');
    }
    const rawRows = Array.isArray(json.items) ? json.items : Array.isArray(json.invoices) ? json.invoices : null;
    if (rawRows === null) {
      throw new EInvoicePullSecurityError('unavailable', 'VNPT response missing items array');
    }
    const items = rawRows.filter(isObj).map((r) =>
      parseNormalizedItem(provider, r, {
        ref: ['fkey', 'id', 'providerRef'],
        sellerTaxCode: ['sellerTaxCode', 'comTaxCode'],
        buyerTaxCode: ['buyerTaxCode', 'cusTaxCode'],
        templateNo: ['pattern', 'templateNo'],
        symbol: ['serial', 'symbol'],
        number: ['no', 'invoiceNo', 'number'],
        issueDate: ['arisingDate', 'issueDate'],
        currency: ['currency'],
        subtotal: ['total', 'subtotal'],
        vatAmount: ['vatAmount'],
        total: ['amount', 'totalAfterTax'],
        status: ['status', 'statusCode', 'statusName'],
      }),
    );
    const nextCursor = asText(json.nextCursor);
    const hasMore = json.hasMore === true || nextCursor !== null;
    return { items, nextCursor, hasMore };
  },
  buildXmlRequest({ baseUrl, creds, query }) {
    const apiKey = requiredCredField(creds, 'apiKey');
    const params = new URLSearchParams({ fkey: query.providerRef, taxCode: query.sellerTaxCode });
    return {
      method: 'GET',
      url: `${baseUrl}/api/v1/readonly/invoices/xml?${params.toString()}`,
      headers: { 'x-api-key': apiKey, accept: 'application/xml, application/json' },
      body: null,
    };
  },
  readXmlEnvelope(body, headers, maxBytes) {
    return extractXmlFromJsonOrRaw(body, headers, maxBytes, ['xml', 'xmlContent', 'fileBase64']);
  },
};

const BKAV_SPEC: ProviderSpec = {
  id: 'bkav_ehoadon',
  defaultBaseUrl: 'https://ws.ehoadon.vn',
  buildListRequest({ baseUrl, creds, query, page, pageSize, cursor }) {
    const partnerGuid = requiredCredField(creds, 'partnerGuid');
    const partnerToken = requiredCredField(creds, 'partnerToken');
    return {
      method: 'POST',
      url: `${baseUrl}/api/v1/invoices/query`,
      headers: {
        'x-partner-guid': partnerGuid,
        'x-partner-token': partnerToken,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        fromDate: query.fromDate,
        toDate: query.toDate,
        pageIndex: page,
        pageSize,
        ...(cursor ? { cursor } : {}),
        direction: query.direction ?? 'purchase',
      }),
    };
  },
  parseListPage(provider, json) {
    if (!isObj(json)) throw new EInvoicePullSecurityError('unavailable', 'Unexpected Bkav response shape');
    if (json.isOk === false || (typeof json.errorCode === 'string' && json.errorCode.trim() !== '')) {
      throw new EInvoicePullSecurityError('unavailable', 'Bkav returned an error response');
    }
    const rawRows = Array.isArray(json.list) ? json.list : Array.isArray(json.items) ? json.items : null;
    if (rawRows === null) {
      throw new EInvoicePullSecurityError('unavailable', 'Bkav response missing list array');
    }
    const items = rawRows.filter(isObj).map((r) =>
      parseNormalizedItem(provider, r, {
        ref: ['invoiceGuid', 'providerRef', 'id'],
        sellerTaxCode: ['sellerTaxCode', 'taxCode'],
        buyerTaxCode: ['buyerTaxCode'],
        templateNo: ['invoiceForm', 'templateNo'],
        symbol: ['invoiceSerial', 'symbol'],
        number: ['invoiceNo', 'number'],
        issueDate: ['invoiceDate', 'issueDate'],
        currency: ['currencyId', 'currency'],
        subtotal: ['subtotal', 'sumItemAmount'],
        vatAmount: ['vatAmount', 'sumTaxAmount'],
        total: ['total', 'sumPaymentAmount'],
        status: ['invoiceStatusId', 'status', 'statusLabel'],
      }),
    );
    const nextCursor = asText(json.nextCursor);
    const hasMore = json.hasMore === true || nextCursor !== null;
    return { items, nextCursor, hasMore };
  },
  buildXmlRequest({ baseUrl, creds, query }) {
    const partnerGuid = requiredCredField(creds, 'partnerGuid');
    const partnerToken = requiredCredField(creds, 'partnerToken');
    const params = new URLSearchParams({ invoiceGuid: query.providerRef, taxCode: query.sellerTaxCode });
    return {
      method: 'GET',
      url: `${baseUrl}/api/v1/invoices/xml?${params.toString()}`,
      headers: {
        'x-partner-guid': partnerGuid,
        'x-partner-token': partnerToken,
        accept: 'application/xml, application/json',
      },
      body: null,
    };
  },
  readXmlEnvelope(body, headers, maxBytes) {
    return extractXmlFromJsonOrRaw(body, headers, maxBytes, ['xml', 'invoiceXml', 'dataBase64']);
  },
};

const EASYINVOICE_SPEC: ProviderSpec = {
  id: 'easyinvoice',
  defaultBaseUrl: 'https://api.easyinvoice.vn',
  buildListRequest({ baseUrl, creds, query, page, pageSize, cursor }) {
    const token = requiredCredField(creds, 'accessToken');
    return {
      method: 'POST',
      url: `${baseUrl}/api/readonly/invoices/list`,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        FromDate: query.fromDate,
        ToDate: query.toDate,
        Page: page,
        PageSize: pageSize,
        ...(cursor ? { Cursor: cursor } : {}),
        Direction: query.direction ?? 'purchase',
      }),
    };
  },
  parseListPage(provider, json) {
    if (!isObj(json)) throw new EInvoicePullSecurityError('unavailable', 'Unexpected EasyInvoice response shape');
    if (json.Success === false || json.success === false || (typeof json.ErrorCode === 'string' && json.ErrorCode.trim() !== '')) {
      throw new EInvoicePullSecurityError('unavailable', 'EasyInvoice returned an error response');
    }
    const dataObj = isObj(json.Data) ? json.Data : json;
    const rawRows = Array.isArray(dataObj.Invoices)
      ? dataObj.Invoices
      : Array.isArray(dataObj.items)
        ? dataObj.items
        : null;
    if (rawRows === null) {
      throw new EInvoicePullSecurityError('unavailable', 'EasyInvoice response missing Invoices array');
    }
    const items = rawRows.filter(isObj).map((r) =>
      parseNormalizedItem(provider, r, {
        ref: ['Ikey', 'ikey', 'providerRef', 'id'],
        sellerTaxCode: ['ComTaxCode', 'sellerTaxCode'],
        buyerTaxCode: ['CusTaxCode', 'buyerTaxCode'],
        templateNo: ['Pattern', 'templateNo'],
        symbol: ['Serial', 'symbol'],
        number: ['No', 'number'],
        issueDate: ['ArisingDate', 'issueDate'],
        currency: ['CurrencyUnit', 'currency'],
        subtotal: ['Total', 'subtotal'],
        vatAmount: ['VATAmount', 'vatAmount'],
        total: ['Amount', 'total'],
        status: ['Status', 'status', 'statusLabel'],
      }),
    );
    const nextCursor = asText(dataObj.NextCursor ?? dataObj.nextCursor);
    const hasMore = dataObj.HasMore === true || dataObj.hasMore === true || nextCursor !== null;
    return { items, nextCursor, hasMore };
  },
  buildXmlRequest({ baseUrl, creds, query }) {
    const token = requiredCredField(creds, 'accessToken');
    const params = new URLSearchParams({ ikey: query.providerRef, taxCode: query.sellerTaxCode });
    return {
      method: 'GET',
      url: `${baseUrl}/api/readonly/invoices/xml?${params.toString()}`,
      headers: { authorization: `Bearer ${token}`, accept: 'application/xml, application/json' },
      body: null,
    };
  },
  readXmlEnvelope(body, headers, maxBytes) {
    return extractXmlFromJsonOrRaw(body, headers, maxBytes, ['XmlData', 'xml', 'fileBase64']);
  },
};

const SPECS: Readonly<Record<EInvoicePullProviderId, ProviderSpec>> = Object.freeze({
  viettel_sinvoice: VIETTEL_SPEC,
  vnpt_invoice: VNPT_SPEC,
  bkav_ehoadon: BKAV_SPEC,
  easyinvoice: EASYINVOICE_SPEC,
});

function buildPullProvider(spec: ProviderSpec, options: EInvoicePullAdapterOptions): EInvoicePullProvider {
  const mode = options.mode ?? 'live';
  assertFixtureAllowed(mode, options.isProduction);

  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? DEFAULT_PULL_MAX_BYTES), DEFAULT_PULL_MAX_BYTES);
  const baseUrlRaw = (options.baseUrl ?? spec.defaultBaseUrl).replace(/\/+$/, '');
  let baseOrigin = baseUrlRaw;
  if (mode === 'live') {
    const parsedBase = assertAllowedPullUrl(spec.id, baseUrlRaw);
    if ((parsedBase.pathname !== '' && parsedBase.pathname !== '/') || parsedBase.search !== '' || parsedBase.hash !== '') {
      throw new EInvoicePullSecurityError('ssrf_blocked', 'Provider baseUrl must be an origin without path, query, or hash');
    }
    baseOrigin = parsedBase.origin;
    if (!options.transport) {
      throw new EInvoicePullSecurityError('unavailable', 'Live pull adapter requires a guarded transport');
    }
  }

  return Object.freeze({
    id: spec.id,
    hosts: EINVOICE_PULL_HOST_ALLOWLISTS[spec.id],
    readOnly: true as const,

    async listInvoices(
      credential: EInvoicePullCredentialInput,
      query: EInvoicePullListQuery,
    ): Promise<EInvoicePullListResult> {
      assertFixtureAllowed(mode, options.isProduction);
      const fromDate = assertIsoDate(query.fromDate);
      const toDate = assertIsoDate(query.toDate);
      const pageSize = boundedPageSize(query.pageSize);
      const maxPages = boundedMaxPages(query.maxPages);
      const timeoutMs = boundedTimeout(query.timeoutMs);

      if (mode === 'fixture') {
        const fixtures = (options.fixtures ?? []).filter(
          (f) => f.provider === spec.id && f.issueDate >= fromDate && f.issueDate <= toDate,
        );
        const limited = fixtures.slice(0, pageSize * maxPages).map(({ xml: _xml, ...item }) => ({
          ...item,
          subtotal: toExactDecimalString(item.subtotal),
          vatAmount: toExactDecimalString(item.vatAmount),
          total: toExactDecimalString(item.total),
        }));
        return {
          items: limited,
          pagesFetched: fixtures.length === 0 ? 0 : 1,
          truncated: fixtures.length > limited.length,
        };
      }

      const creds = resolveCredentialJson(spec.id, credential);
      const transport = options.transport!;
      const collected: EInvoicePullItem[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let pagesFetched = 0;
      let truncated = false;

      for (let page = 1; page <= maxPages; page += 1) {
        const req = spec.buildListRequest({
          baseUrl: baseOrigin,
          creds,
          query: { ...query, fromDate, toDate },
          page,
          pageSize,
          cursor,
        });
        const res = await performGuardedCall(spec.id, transport, {
          ...req,
          timeoutMs,
          maxBytes,
        });
        const parsedJson = parseJsonBody(res.body, maxBytes);
        const pageResult = spec.parseListPage(spec.id, parsedJson, page, pageSize);
        pagesFetched += 1;
        if (pageResult.items.length > pageSize) {
          collected.push(...pageResult.items.slice(0, pageSize));
          truncated = true;
          break;
        }
        collected.push(...pageResult.items);

        if (!pageResult.hasMore) {
          break;
        }
        // Break early on an empty page with no cursor to avoid burning maxPages on providers
        // that keep echoing hasMore/totalRows with zero rows. Preserve cursor loop checks when
        // nextCursor is present (and flag truncated when breaking with hasMore still true).
        if (pageResult.items.length === 0 && pageResult.nextCursor === null) {
          truncated = true;
          break;
        }
        if (page === maxPages) {
          truncated = true;
          break;
        }
        if (pageResult.nextCursor !== null) {
          if (seenCursors.has(pageResult.nextCursor)) {
            throw new EInvoicePullSecurityError('pagination_exceeded', 'Repeated pagination cursor detected');
          }
          seenCursors.add(pageResult.nextCursor);
          cursor = pageResult.nextCursor;
        }
      }

      return { items: collected, pagesFetched, truncated };
    },

    async fetchXml(
      credential: EInvoicePullCredentialInput,
      query: EInvoicePullXmlQuery,
    ): Promise<EInvoicePullXmlResult> {
      assertFixtureAllowed(mode, options.isProduction);
      if (!query.providerRef.trim() || !query.sellerTaxCode.trim()) {
        throw new EInvoicePullSecurityError('unavailable', 'providerRef and sellerTaxCode are required');
      }
      if (mode === 'fixture') {
        const found = (options.fixtures ?? []).find(
          (f) => f.provider === spec.id && f.providerRef === query.providerRef && f.sellerTaxCode === query.sellerTaxCode,
        );
        if (!found) {
          throw new EInvoicePullSecurityError('unavailable', 'Fixture XML not found');
        }
        const xmlBytes = validateXmlBytes(new TextEncoder().encode(found.xml), maxBytes);
        return {
          providerRef: query.providerRef,
          xmlBytes,
          sha256: sha256Hex(xmlBytes),
        };
      }

      const creds = resolveCredentialJson(spec.id, credential);
      const req = spec.buildXmlRequest({ baseUrl: baseOrigin, creds, query });
      const res = await performGuardedCall(spec.id, options.transport!, {
        ...req,
        timeoutMs: boundedTimeout(query.timeoutMs),
        maxBytes,
      });
      const xmlBytes = spec.readXmlEnvelope(res.body, res.headers, maxBytes);
      return {
        providerRef: query.providerRef,
        xmlBytes,
        sha256: sha256Hex(xmlBytes),
      };
    },
  });
}

export function createEInvoicePullProvider(
  provider: EInvoicePullProviderId,
  options: EInvoicePullAdapterOptions,
): EInvoicePullProvider {
  return buildPullProvider(SPECS[provider], options);
}

export const createViettelSInvoicePullProvider = (options: EInvoicePullAdapterOptions): EInvoicePullProvider =>
  buildPullProvider(VIETTEL_SPEC, options);

export const createVnptInvoicePullProvider = (options: EInvoicePullAdapterOptions): EInvoicePullProvider =>
  buildPullProvider(VNPT_SPEC, options);

export const createBkavEInvoicePullProvider = (options: EInvoicePullAdapterOptions): EInvoicePullProvider =>
  buildPullProvider(BKAV_SPEC, options);

export const createEasyInvoicePullProvider = (options: EInvoicePullAdapterOptions): EInvoicePullProvider =>
  buildPullProvider(EASYINVOICE_SPEC, options);
