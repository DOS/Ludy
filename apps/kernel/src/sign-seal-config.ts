// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in BYO PDF Document Sealing boundary (Wave 37D Slice 106, #11286):
//   - Validates PKCS#12 (.p12/.pfx) containers via Node's in-process OpenSSL tls.createSecureContext
//     and X.509 PEM certificate chains + private keys via node:crypto (rejecting expired certs on save).
//   - Encrypts private PKCS#12/key bytes, passphrases, and CSC Cloud HSM API secrets at rest via
//     CredentialBroker (credentials.ts), never returning or logging plaintext secrets.
//   - Enforces SSRF-safe egressFetch({ httpsOnly: true }) for CSC Cloud HSM API signing calls.
//   - Preserves $0 self-signed default whenever org_seal_config is disabled or mode = 'self_signed'.
import { X509Certificate, createPrivateKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import {
  DomainError,
  EgressError,
  egressFetch,
  type CredentialBroker,
  type EgressOptions,
} from '@ludy/kernel-runtime';
import {
  CaProviderError,
  assembleDetachedCmsSignedData,
  isCmsSignedDataDer,
  preparePadesSignedAttrs,
  resolveCmsOrWrapRawSignature,
} from '@ludy/sign';
import type { SignSealMode } from '@ludy/kernel-contract';

export const SIGN_ORG_SEAL_CREDENTIAL_PROVIDER = 'sign-org-seal';
const MAX_PKCS12_BYTES = 131_072; // 128 KiB
const MAX_CSC_RESPONSE_BYTES = 262_144; // 256 KiB
const CERT_PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export interface ParsedSealCertMetadata {
  readonly subject: string;
  readonly issuer: string;
  readonly serial: string;
  readonly validFromIso: string;
  readonly validUntilIso: string;
  readonly chainDer: readonly Uint8Array[];
}

export interface OrgSealSecretPayload {
  readonly mode: 'pkcs12' | 'csc';
  readonly pkcs12Base64?: string;
  readonly pkcs12Passphrase?: string;
  readonly certPem?: string;
  readonly privateKeyPem?: string;
  readonly cscApiSecret?: string;
}

export interface SealedOrgSealCredential {
  readonly keyId: string;
  readonly envelopeBase64: string;
  readonly hint: string;
}

export function extractPemCertificateBlocks(pem: string): string[] {
  const matches = pem.match(CERT_PEM_BLOCK_RE);
  return matches ? matches.map((block) => block.trim()) : [];
}

export function parseAndValidateSealCertPem(
  certPem: string,
  now: Date = new Date(),
): ParsedSealCertMetadata {
  const blocks = extractPemCertificateBlocks(certPem);
  if (blocks.length === 0) {
    throw new DomainError(
      'SIGN_SEAL_INVALID_CERT',
      422,
      'Chứng thư PEM không hợp lệ (thiếu khối BEGIN CERTIFICATE)',
    );
  }
  const parsedCerts: X509Certificate[] = [];
  for (const block of blocks) {
    try {
      parsedCerts.push(new X509Certificate(block));
    } catch {
      throw new DomainError('SIGN_SEAL_INVALID_CERT', 422, 'Không thể đọc chứng thư X.509 PEM');
    }
  }
  const leaf = parsedCerts[0]!;
  const validFromDate = new Date(leaf.validFrom);
  const validUntilDate = new Date(leaf.validTo);
  if (Number.isNaN(validFromDate.getTime()) || Number.isNaN(validUntilDate.getTime())) {
    throw new DomainError('SIGN_SEAL_INVALID_CERT', 422, 'Ngày hiệu lực chứng thư X.509 không hợp lệ');
  }
  if (validFromDate.getTime() > now.getTime()) {
    throw new DomainError(
      'SIGN_SEAL_CERT_NOT_YET_VALID',
      422,
      'Chứng thư niêm phong PDF chưa đến ngày hiệu lực. Vui lòng dùng chứng thư đang có hiệu lực.',
    );
  }
  if (validUntilDate.getTime() <= now.getTime()) {
    throw new DomainError(
      'SIGN_SEAL_CERT_EXPIRED',
      422,
      'Chứng thư niêm phong PDF đã hết hạn và không thể lưu. Vui lòng dùng chứng thư còn hiệu lực.',
    );
  }
  return {
    subject: leaf.subject.replace(/\s+/g, ' ').trim().slice(0, 512),
    issuer: leaf.issuer.replace(/\s+/g, ' ').trim().slice(0, 512),
    serial: leaf.serialNumber.trim().slice(0, 128),
    validFromIso: validFromDate.toISOString(),
    validUntilIso: validUntilDate.toISOString(),
    chainDer: parsedCerts.map((c) => new Uint8Array(c.raw)),
  };
}

export function validatePkcs12Bundle(input: {
  pkcs12Base64?: string | undefined;
  pkcs12Passphrase?: string | undefined;
  certPem?: string | undefined;
  privateKeyPem?: string | undefined;
  now?: Date | undefined;
}): {
  certMeta: ParsedSealCertMetadata | null;
  secretPayload: OrgSealSecretPayload;
  hintSuffix: string;
} {
  const now = input.now ?? new Date();
  let pfxBytes: Buffer | null = null;

  if (input.pkcs12Base64) {
    const cleaned = input.pkcs12Base64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+=*$/.test(cleaned)) {
      throw new DomainError('SIGN_SEAL_INVALID_PKCS12', 422, 'Dữ liệu PKCS#12 (.p12/.pfx) không phải base64 hợp lệ');
    }
    pfxBytes = Buffer.from(cleaned, 'base64');
    if (pfxBytes.byteLength === 0 || pfxBytes.byteLength > MAX_PKCS12_BYTES) {
      throw new DomainError(
        'SIGN_SEAL_INVALID_PKCS12',
        422,
        'Kích thước tệp PKCS#12 (.p12/.pfx) không hợp lệ (tối đa 128 KB)',
      );
    }
    try {
      // Validates PKCS#12 ASN.1 structure, MAC, and passphrase in-process via OpenSSL.
      createSecureContext({
        pfx: pfxBytes,
        passphrase: input.pkcs12Passphrase ?? '',
      });
    } catch {
      throw new DomainError(
        'SIGN_SEAL_INVALID_PKCS12',
        422,
        'Tệp PKCS#12 (.p12/.pfx) không hợp lệ hoặc sai mật khẩu giải mã',
      );
    }
  }

  let certMeta: ParsedSealCertMetadata | null = null;
  if (input.certPem) {
    certMeta = parseAndValidateSealCertPem(input.certPem, now);
  }

  if (input.privateKeyPem) {
    let keyObj;
    try {
      keyObj = createPrivateKey({
        key: input.privateKeyPem,
        ...(input.pkcs12Passphrase ? { passphrase: input.pkcs12Passphrase } : {}),
      });
    } catch {
      throw new DomainError(
        'SIGN_SEAL_INVALID_PRIVATE_KEY',
        422,
        'Khóa riêng PEM không hợp lệ hoặc sai mật khẩu giải mã',
      );
    }
    if (certMeta && input.certPem) {
      const leafBlock = extractPemCertificateBlocks(input.certPem)[0];
      const leafCert = leafBlock ? new X509Certificate(leafBlock) : null;
      if (leafCert && !leafCert.checkPrivateKey(keyObj)) {
        throw new DomainError(
          'SIGN_SEAL_KEY_CERT_MISMATCH',
          422,
          'Khóa riêng không khớp với chứng thư X.509 đã tải lên',
        );
      }
    }
  }

  if (!certMeta || !input.privateKeyPem) {
    throw new DomainError(
      'SIGN_SEAL_CREDENTIAL_REQUIRED',
      422,
      'Cần cung cấp chuỗi chứng thư X.509 PEM và khóa riêng PEM (kèm tệp PKCS#12 .p12/.pfx nếu có) để kiểm tra hạn dùng và ký niêm phong PDF',
    );
  }

  const secretPayload: OrgSealSecretPayload = {
    mode: 'pkcs12',
    ...(input.pkcs12Base64 ? { pkcs12Base64: input.pkcs12Base64.replace(/\s+/g, '') } : {}),
    ...(input.pkcs12Passphrase !== undefined ? { pkcs12Passphrase: input.pkcs12Passphrase } : {}),
    certPem: input.certPem!.trim(),
    privateKeyPem: input.privateKeyPem.trim(),
  };

  const hintSuffix = certMeta.serial.slice(-4);

  return { certMeta, secretPayload, hintSuffix };
}

export function assertSafeCscBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DomainError('SIGN_SEAL_CSC_URL_INVALID', 422, 'URL dịch vụ CSC Cloud HSM không hợp lệ');
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new DomainError(
      'SIGN_SEAL_CSC_HTTPS_REQUIRED',
      422,
      'URL dịch vụ CSC Cloud HSM bắt buộc dùng HTTPS và không chứa thông tin đăng nhập',
    );
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new DomainError(
      'SIGN_SEAL_CSC_URL_BLOCKED',
      422,
      'URL dịch vụ CSC Cloud HSM chỉ hỗ trợ cổng HTTPS mặc định (443)',
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('::ffff:') ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('127.') ||
    host.startsWith('169.254.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^(?:\d+|0x[0-9a-f]+)$/i.test(host)
  ) {
    throw new DomainError(
      'SIGN_SEAL_CSC_URL_BLOCKED',
      422,
      'Không cho phép kết nối CSC Cloud HSM tới địa chỉ nội bộ hoặc loopback',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function sealOrgSealCredential(
  broker: CredentialBroker,
  orgId: string,
  mode: Exclude<SignSealMode, 'self_signed'>,
  payload: OrgSealSecretPayload,
  hintSuffix: string,
): SealedOrgSealCredential {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  let serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > 32 * 1024 && payload.pkcs12Base64 && payload.certPem && payload.privateKeyPem) {
    const compact: OrgSealSecretPayload = {
      mode: payload.mode,
      ...(payload.pkcs12Passphrase !== undefined ? { pkcs12Passphrase: payload.pkcs12Passphrase } : {}),
      certPem: payload.certPem,
      privateKeyPem: payload.privateKeyPem,
    };
    serialized = JSON.stringify(compact);
  }
  if (Buffer.byteLength(serialized, 'utf8') > 32 * 1024) {
    throw new DomainError(
      'SIGN_SEAL_CREDENTIAL_TOO_LARGE',
      422,
      'Dữ liệu chứng thư niêm phong vượt quá giới hạn lưu trữ an toàn (32 KB)',
    );
  }
  const sealed = broker.seal(serialized, {
    orgId,
    provider: SIGN_ORG_SEAL_CREDENTIAL_PROVIDER,
    externalAccountId: orgId,
  });
  const prefix = mode === 'pkcs12' ? 'p12' : 'csc';
  const safeSuffix = hintSuffix.replace(/[^A-Za-z0-9]/g, '').slice(-6) || '****';
  return {
    keyId: sealed.keyId,
    envelopeBase64: sealed.envelope.toString('base64'),
    hint: `${prefix}_****${safeSuffix}`,
  };
}

export function openOrgSealCredential(
  broker: CredentialBroker,
  orgId: string,
  keyId: string,
  envelopeBase64: string,
): OrgSealSecretPayload {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const raw = broker.open(
    {
      keyId,
      envelope: Buffer.from(envelopeBase64, 'base64'),
    },
    {
      orgId,
      provider: SIGN_ORG_SEAL_CREDENTIAL_PROVIDER,
      externalAccountId: orgId,
    },
  );
  const parsed = JSON.parse(raw) as OrgSealSecretPayload;
  if (!parsed || (parsed.mode !== 'pkcs12' && parsed.mode !== 'csc')) {
    throw new DomainError('SIGN_SEAL_CREDENTIAL_CORRUPT', 500, 'Stored BYO seal credential payload is invalid');
  }
  return parsed;
}

export function signDigestWithLocalSealKey(input: {
  digestSha256: string;
  certPem: string;
  privateKeyPem: string;
  passphrase?: string | undefined;
  now?: Date | undefined;
}): {
  cmsDer: Uint8Array;
  subFilter: 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached';
} {
  const meta = parseAndValidateSealCertPem(input.certPem, input.now ?? new Date());
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: input.privateKeyPem,
      ...(input.passphrase ? { passphrase: input.passphrase } : {}),
    });
  } catch {
    throw new DomainError(
      'SIGN_SEAL_INVALID_PRIVATE_KEY',
      422,
      'Stored BYO private key could not be unlocked with configured passphrase',
    );
  }
  const prepared = preparePadesSignedAttrs({
    digestSha256: input.digestSha256,
    certificateChainDer: meta.chainDer,
  });
  // RFC 5652 section 5.4: sign DER(SET OF Attribute) (tag 0x31), while embedding IMPLICIT [0] (tag 0xa0).
  const canonicalSet = Uint8Array.from(prepared.signedAttrsDer);
  canonicalSet[0] = 0x31;
  const rawSig = new Uint8Array(cryptoSign('sha256', Buffer.from(canonicalSet), privateKey));
  const cmsDer = assembleDetachedCmsSignedData({
    rawSignature: rawSig,
    certificateChainDer: meta.chainDer,
    signedAttrsDer: prepared.signedAttrsDer,
  });
  if (!cmsDer) {
    throw new DomainError('SIGN_SEAL_SIGN_FAILED', 500, 'Failed to assemble detached CMS SignedData for BYO seal');
  }
  return {
    cmsDer,
    subFilter: 'ETSI.CAdES.detached',
  };
}

export async function signDigestWithCscCloudHsm(input: {
  cscBaseUrl: string;
  cscCredentialId: string;
  cscApiSecret: string;
  digestSha256: string;
  certPem?: string | undefined;
  egressOptions?: EgressOptions | undefined;
  fetchImpl?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
}): Promise<{
  cmsDer: Uint8Array;
  subFilter: 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached';
}> {
  const safeBase = assertSafeCscBaseUrl(input.cscBaseUrl);
  const trimmedSecret = input.cscApiSecret.trim();
  if (!trimmedSecret || !/^[\x21-\x7e]+$/.test(trimmedSecret)) {
    throw new DomainError(
      'SIGN_SEAL_CSC_AUTH_OR_CONFIG',
      422,
      'CSC Cloud HSM API secret is empty or contains invalid HTTP header characters',
    );
  }
  if (!input.certPem || !input.certPem.trim()) {
    throw new DomainError(
      'SIGN_SEAL_CSC_CERT_REQUIRED',
      422,
      'CSC Cloud HSM requires a configured X.509 certificate chain to verify and assemble PAdES signatures',
    );
  }
  const certMeta = parseAndValidateSealCertPem(input.certPem);
  const leafCert = new X509Certificate(Buffer.from(certMeta.chainDer[0]!));
  const keyType = leafCert.publicKey.asymmetricKeyType;
  let signAlgo: string;
  if (keyType === 'ec') {
    signAlgo = '1.2.840.10045.4.3.2';
  } else if (keyType === 'rsa') {
    signAlgo = '1.2.840.113549.1.1.11';
  } else {
    throw new DomainError(
      'SIGN_SEAL_INVALID_CERT',
      422,
      `Unsupported CSC certificate public key type: ${keyType ?? 'unknown'}`,
    );
  }

  const prepared = preparePadesSignedAttrs({
    digestSha256: input.digestSha256,
    certificateChainDer: certMeta.chainDer,
  });
  const signedAttrsDer = prepared.signedAttrsDer;
  const hashHexToSign = prepared.signedAttrsSetSha256;

  const egressOpts: EgressOptions & { httpsOnly?: boolean } = {
    httpsOnly: true,
    timeoutMs: 15_000,
    maxBytes: MAX_CSC_RESPONSE_BYTES,
    overLimit: 'fail',
    ...(input.egressOptions ? input.egressOptions : {}),
  };
  const fetcher = input.fetchImpl ?? egressFetch(egressOpts);

  const hashBase64 = Buffer.from(hashHexToSign, 'hex').toString('base64');
  const signUrl = `${safeBase}/csc/v1/signatures/signHash`;
  let response: Response;
  try {
    response = await fetcher(signUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${trimmedSecret}`,
      },
      body: JSON.stringify({
        credentialID: input.cscCredentialId,
        hash: [hashBase64],
        hashAlgo: '2.16.840.1.101.3.4.2.1',
        signAlgo,
      }),
    });
  } catch (error) {
    if (error instanceof DomainError || error instanceof EgressError) {
      throw error;
    }
    throw new DomainError(
      'SIGN_SEAL_CSC_FAILED',
      503,
      'CSC Cloud HSM signing request failed due to a transport error',
    );
  }

  if (!response.ok) {
    if (response.status >= 300 && response.status < 400) {
      throw new DomainError(
        'SIGN_SEAL_CSC_URL_BLOCKED',
        422,
        `CSC Cloud HSM endpoint redirected with HTTP ${response.status}`,
      );
    }
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      throw new DomainError(
        'SIGN_SEAL_CSC_AUTH_OR_CONFIG',
        422,
        `CSC Cloud HSM rejected credentials or request with HTTP ${response.status}`,
      );
    }
    throw new DomainError(
      'SIGN_SEAL_CSC_FAILED',
      503,
      `CSC Cloud HSM signing request failed with HTTP ${response.status}`,
    );
  }

  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const signatures = Array.isArray(json?.signatures) ? json.signatures : [];
  const firstSigB64 = typeof signatures[0] === 'string' ? signatures[0].trim() : '';
  if (!firstSigB64) {
    throw new DomainError(
      'SIGN_SEAL_CSC_INVALID_RESPONSE',
      422,
      'CSC Cloud HSM response did not include signature bytes',
    );
  }
  const sigBytes = new Uint8Array(Buffer.from(firstSigB64, 'base64'));
  if (isCmsSignedDataDer(sigBytes)) {
    throw new DomainError(
      'SIGN_SEAL_CSC_SIGNATURE_MISMATCH',
      422,
      'CSC Cloud HSM returned an unverified CMS envelope instead of a raw hash signature',
    );
  }
  const canonicalSet = Uint8Array.from(signedAttrsDer);
  canonicalSet[0] = 0x31;
  let signatureValid = false;
  try {
    signatureValid = cryptoVerify('sha256', Buffer.from(canonicalSet), leafCert.publicKey, Buffer.from(sigBytes));
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new DomainError(
      'SIGN_SEAL_CSC_SIGNATURE_MISMATCH',
      422,
      'CSC Cloud HSM signature does not verify against the configured X.509 certificate public key',
    );
  }
  let resolved;
  try {
    resolved = await resolveCmsOrWrapRawSignature({
      providerLabel: 'CSC Cloud HSM',
      sigBytes,
      rawChain: undefined,
      inlineChainDer: certMeta.chainDer,
      signedAttrsDer,
      loadChainDer: async () => certMeta.chainDer,
    });
  } catch (error) {
    if (error instanceof CaProviderError) {
      throw new DomainError('SIGN_SEAL_CSC_INVALID_RESPONSE', 422, error.message);
    }
    throw error;
  }
  return {
    cmsDer: resolved.cmsDer,
    subFilter: resolved.subFilter,
  };
}
