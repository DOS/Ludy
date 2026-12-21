// SPDX-License-Identifier: AGPL-3.0-only
// SSRF-safe External Template Catalog HTTP adapter & credential broker helper for eSign Wave 37A-2 (#11284):
//   - Strictly uses egressFetch({ httpsOnly: true, maxRedirects: 0 }) on every outbound call so private IPs,
//     loopback, link-local metadata endpoints, non-HTTPS URLs, non-443 ports, and redirects fail closed.
//   - Encrypts optional bearer API keys at rest via CredentialBroker (credentials.ts); keys are never returned
//     in API responses or written to logs.
//   - Zero customer, signer, org, or contract data ever leaves Ludy: outbound requests carry only the catalog
//     search query (q, category) or opaque template itemId.
import { z } from 'zod';
import {
  SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN,
  SIGN_TEMPLATE_CATALOG_MAX_ITEMS,
  zSignTemplateCatalogRemoteItemDetail,
  zSignTemplateCatalogRemoteItemSummary,
  type SignTemplateCatalogImportItemResult,
  type SignTemplateCatalogRemoteItemDetail,
  type SignTemplateCatalogRemoteItemSummary,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  egressFetch,
  fileKey,
  putFile,
  type BlobStore,
  type CredentialBroker,
  type EgressOptions,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import {
  neutralizeContractInputText,
  normalizeCatalogBaseUrl,
  renderExternalCatalogTemplatePdf,
  type SignTemplateCatalogFetchSourceRecord,
} from '@ludy/mod-sign';

export const SIGN_TEMPLATE_CATALOG_PROVIDER = 'sign-template-catalog';
const CATALOG_FETCH_TIMEOUT_MS = 10_000;
const CATALOG_FETCH_MAX_BYTES = 512 * 1024;
const CATALOG_USER_AGENT = 'Ludy-TemplateCatalog/1';

export interface SealedCatalogApiKey {
  keyId: string;
  envelopeBase64: string;
  hint: string;
}

export function sealSignTemplateCatalogApiKey(
  broker: CredentialBroker,
  orgId: string,
  baseUrl: string,
  plaintextApiKey: string,
): SealedCatalogApiKey {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const normalizedUrl = normalizeCatalogBaseUrl(baseUrl);
  const trimmed = plaintextApiKey.trim();
  if (!trimmed) {
    throw new DomainError('SIGN_CATALOG_API_KEY_EMPTY', 422, 'API key nguồn mẫu không được để trống');
  }
  const sealed = broker.seal(trimmed, {
    orgId,
    provider: SIGN_TEMPLATE_CATALOG_PROVIDER,
    externalAccountId: `${orgId}:${normalizedUrl}`,
  });
  const suffix = trimmed.length >= 6 ? trimmed.slice(-4) : '****';
  return {
    keyId: sealed.keyId,
    envelopeBase64: sealed.envelope.toString('base64'),
    hint: `cat_****${suffix}`,
  };
}

export function openSignTemplateCatalogApiKey(
  broker: CredentialBroker,
  orgId: string,
  baseUrl: string,
  sealed: { keyId: string; envelopeBase64: string },
): string {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const normalizedUrl = normalizeCatalogBaseUrl(baseUrl);
  return broker.open(
    {
      keyId: sealed.keyId,
      envelope: Buffer.from(sealed.envelopeBase64, 'base64'),
    },
    {
      orgId,
      provider: SIGN_TEMPLATE_CATALOG_PROVIDER,
      externalAccountId: `${orgId}:${normalizedUrl}`,
    },
  );
}

function mapEgressError(error: unknown): never {
  if (error instanceof DomainError) throw error;
  if (error instanceof EgressError) {
    if (error.code === 'blocked' || error.code === 'invalid_url' || error.code === 'redirects') {
      throw new DomainError(
        'SIGN_CATALOG_SSRF_BLOCKED',
        422,
        'Địa chỉ nguồn mẫu bị chặn bởi chính sách bảo mật (chỉ chấp nhận HTTPS công khai, không chuyển hướng)',
      );
    }
    if (error.code === 'timeout') {
      throw new DomainError('SIGN_CATALOG_TIMEOUT', 504, 'Nguồn mẫu hợp đồng ngoài phản hồi quá thời gian cho phép');
    }
    if (error.code === 'too_large') {
      throw new DomainError('SIGN_CATALOG_RESPONSE_TOO_LARGE', 502, 'Phản hồi từ nguồn mẫu vượt quá giới hạn 512 KB');
    }
    throw new DomainError('SIGN_CATALOG_FETCH_FAILED', 502, 'Không thể kết nối tới nguồn mẫu hợp đồng ngoài');
  }
  throw new DomainError('SIGN_CATALOG_FETCH_FAILED', 502, 'Không thể kết nối tới nguồn mẫu hợp đồng ngoài');
}

function buildCatalogEgress(egress?: Partial<EgressOptions>) {
  return egressFetch({
    timeoutMs: CATALOG_FETCH_TIMEOUT_MS,
    maxBytes: CATALOG_FETCH_MAX_BYTES,
    overLimit: 'fail',
    maxRedirects: 0,
    httpsOnly: true,
    userAgent: CATALOG_USER_AGENT,
    accept: 'application/json',
    ...egress,
  });
}

function buildCatalogHeaders(apiKey?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

const zRemoteCatalogListResponse = z.union([
  z.array(zSignTemplateCatalogRemoteItemSummary).max(SIGN_TEMPLATE_CATALOG_MAX_ITEMS),
  z.object({
    items: z.array(zSignTemplateCatalogRemoteItemSummary).max(SIGN_TEMPLATE_CATALOG_MAX_ITEMS),
  }),
]);

export async function fetchExternalCatalogList(params: {
  baseUrl: string;
  apiKey?: string | null;
  q?: string | undefined;
  category?: string | undefined;
  egress?: Partial<EgressOptions> | undefined;
}): Promise<SignTemplateCatalogRemoteItemSummary[]> {
  const base = normalizeCatalogBaseUrl(params.baseUrl);
  const url = new URL(`${base}/templates`);
  if (params.q && params.q.trim()) {
    url.searchParams.set('q', params.q.trim().slice(0, 120));
  }
  if (params.category && params.category.trim()) {
    url.searchParams.set('category', params.category.trim().slice(0, 80));
  }

  const guarded = buildCatalogEgress(params.egress);
  let res: Response;
  try {
    res = await guarded(url.toString(), {
      method: 'GET',
      headers: buildCatalogHeaders(params.apiKey),
    });
  } catch (error) {
    mapEgressError(error);
  }

  if (res.status >= 300 && res.status < 400) {
    throw new DomainError(
      'SIGN_CATALOG_SSRF_BLOCKED',
      422,
      'Nguồn mẫu hợp đồng ngoài không được phép chuyển hướng (HTTP 3xx)',
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new DomainError('SIGN_CATALOG_UNAUTHORIZED', 502, 'Nguồn mẫu từ chối xác thực API key (HTTP 401/403)');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new DomainError('SIGN_CATALOG_UPSTREAM_ERROR', 502, `Nguồn mẫu trả về lỗi HTTP ${res.status}`);
  }

  let rawJson: unknown;
  try {
    rawJson = await res.json();
  } catch {
    throw new DomainError('SIGN_CATALOG_INVALID_JSON', 502, 'Nguồn mẫu không trả về JSON hợp lệ');
  }

  const parsed = zRemoteCatalogListResponse.safeParse(rawJson);
  if (!parsed.success) {
    throw new DomainError(
      'SIGN_CATALOG_INVALID_SCHEMA',
      502,
      'Dữ liệu danh sách mẫu từ nguồn ngoài không đúng chuẩn Open API',
    );
  }
  return Array.isArray(parsed.data) ? parsed.data : parsed.data.items;
}

export async function fetchExternalCatalogItem(params: {
  baseUrl: string;
  apiKey?: string | null;
  itemId: string;
  egress?: Partial<EgressOptions> | undefined;
}): Promise<SignTemplateCatalogRemoteItemDetail> {
  if (!SIGN_TEMPLATE_CATALOG_ITEM_ID_PATTERN.test(params.itemId)) {
    throw new DomainError('SIGN_CATALOG_INVALID_ITEM_ID', 422, 'Mã mẫu hợp đồng ngoài không hợp lệ');
  }
  const base = normalizeCatalogBaseUrl(params.baseUrl);
  const url = `${base}/templates/${encodeURIComponent(params.itemId)}`;

  const guarded = buildCatalogEgress(params.egress);
  let res: Response;
  try {
    res = await guarded(url, {
      method: 'GET',
      headers: buildCatalogHeaders(params.apiKey),
    });
  } catch (error) {
    mapEgressError(error);
  }

  if (res.status >= 300 && res.status < 400) {
    throw new DomainError(
      'SIGN_CATALOG_SSRF_BLOCKED',
      422,
      'Nguồn mẫu hợp đồng ngoài không được phép chuyển hướng (HTTP 3xx)',
    );
  }
  if (res.status === 404) {
    throw new DomainError('SIGN_CATALOG_ITEM_NOT_FOUND', 404, 'Không tìm thấy mẫu hợp đồng này trên nguồn ngoài');
  }
  if (res.status >= 300 && res.status < 400) {
    throw new DomainError(
      'SIGN_CATALOG_SSRF_BLOCKED',
      422,
      'Nguồn mẫu hợp đồng ngoài không được phép chuyển hướng (HTTP 3xx)',
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new DomainError('SIGN_CATALOG_UNAUTHORIZED', 502, 'Nguồn mẫu từ chối xác thực API key (HTTP 401/403)');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new DomainError('SIGN_CATALOG_UPSTREAM_ERROR', 502, `Nguồn mẫu trả về lỗi HTTP ${res.status}`);
  }

  let rawJson: unknown;
  try {
    rawJson = await res.json();
  } catch {
    throw new DomainError('SIGN_CATALOG_INVALID_JSON', 502, 'Nguồn mẫu không trả về JSON hợp lệ');
  }

  const parsed = zSignTemplateCatalogRemoteItemDetail.safeParse(rawJson);
  if (!parsed.success) {
    throw new DomainError(
      'SIGN_CATALOG_INVALID_SCHEMA',
      502,
      'Chi tiết mẫu từ nguồn ngoài không đúng chuẩn Open API',
    );
  }
  if (parsed.data.id !== params.itemId) {
    throw new DomainError(
      'SIGN_CATALOG_ITEM_ID_MISMATCH',
      502,
      'Mã mẫu do nguồn ngoài trả về không khớp với mẫu đã chọn',
    );
  }
  return parsed.data;
}

async function resolveEnabledCatalogSource(params: {
  runtime: Runtime;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  sourceId: string;
}): Promise<{ source: SignTemplateCatalogFetchSourceRecord; apiKey: string | null }> {
  const source = await params.runtime.query<SignTemplateCatalogFetchSourceRecord | null>(
    'sign.template_catalog.read_for_fetch',
    { sourceId: params.sourceId },
    { actor: params.actor, orgId: params.orgId },
  );
  if (!source) {
    throw new DomainError('SIGN_CATALOG_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn mẫu hợp đồng ngoài');
  }
  if (!source.enabled) {
    throw new DomainError('SIGN_CATALOG_SOURCE_DISABLED', 409, 'Nguồn mẫu hợp đồng ngoài đang tắt');
  }
  let apiKey: string | null = null;
  if (source.credentialKeyId && source.credentialEnvelopeBase64) {
    if (!params.broker || params.broker.id === 'none') {
      throw new DomainError(
        'BROKER_NOT_CONFIGURED',
        503,
        'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
      );
    }
    apiKey = openSignTemplateCatalogApiKey(params.broker, params.orgId, source.baseUrl, {
      keyId: source.credentialKeyId,
      envelopeBase64: source.credentialEnvelopeBase64,
    });
  }
  return { source, apiKey };
}

export async function searchExternalCatalog(params: {
  runtime: Runtime;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  sourceId: string;
  q?: string | undefined;
  category?: string | undefined;
  egress?: Partial<EgressOptions> | undefined;
}): Promise<{ sourceId: string; sourceName: string; items: SignTemplateCatalogRemoteItemSummary[] }> {
  const { source, apiKey } = await resolveEnabledCatalogSource(params);
  const items = await fetchExternalCatalogList({
    baseUrl: source.baseUrl,
    apiKey,
    q: params.q,
    category: params.category,
    egress: params.egress,
  });
  return {
    sourceId: source.id,
    sourceName: source.name,
    items,
  };
}

export async function importExternalCatalogItem(params: {
  runtime: Runtime;
  store: BlobStore;
  broker: CredentialBroker | undefined;
  orgId: string;
  actor: UserActor;
  sourceId: string;
  itemId: string;
  titleOverride?: string | undefined;
  idempotencyKey?: string | undefined;
  egress?: Partial<EgressOptions> | undefined;
}): Promise<SignTemplateCatalogImportItemResult> {
  const { source, apiKey } = await resolveEnabledCatalogSource(params);
  const remoteItem = await fetchExternalCatalogItem({
    baseUrl: source.baseUrl,
    apiKey,
    itemId: params.itemId,
    egress: params.egress,
  });

  const rendered = renderExternalCatalogTemplatePdf(remoteItem);
  const finalTitle =
    (params.titleOverride ? neutralizeContractInputText(params.titleOverride).slice(0, 300) : '') ||
    rendered.title;

  const storageKey = fileKey(params.orgId, rendered.sha256);
  await params.runtime.execute(
    'kernel.file.upload.admit',
    { sizeBytes: rendered.bytes.byteLength, sha256: rendered.sha256 },
    { actor: params.actor, orgId: params.orgId },
  );
  const generation = await putFile(params.store, storageKey, rendered.bytes, 'application/pdf', rendered.sha256);
  const ingested = await params.runtime.execute<{ fileId: string }>(
    'kernel.file.ingest',
    {
      filename: rendered.filename,
      contentType: 'application/pdf',
      sizeBytes: rendered.bytes.byteLength,
      sha256: rendered.sha256,
      storageKey,
      generation,
      source: 'sign_document',
    },
    { actor: params.actor, orgId: params.orgId },
  );

  return params.runtime.execute<SignTemplateCatalogImportItemResult>(
    'sign.template_catalog.import_item',
    {
      sourceId: params.sourceId,
      itemId: remoteItem.id,
      sourceFileId: ingested.fileId,
      title: finalTitle,
      description: remoteItem.description ?? `Nhập từ nguồn ngoài: ${source.name}`,
      pageCount: rendered.pageCount,
      pageDimensions: [...rendered.pageDimensions],
      variableKeys: [...rendered.variableKeys],
      fields: rendered.preplacedFields.map((f) => ({
        roleKey: f.roleKey,
        fieldType: f.fieldType,
        pageNumber: f.pageNumber,
        xNorm: f.xNorm,
        yNorm: f.yNorm,
        wNorm: f.wNorm,
        hNorm: f.hNorm,
        label: f.label,
        required: f.required,
        ...(f.fontSizePt !== undefined ? { fontSizePt: f.fontSizePt } : {}),
      })),
    },
    {
      actor: params.actor,
      orgId: params.orgId,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  );
}
