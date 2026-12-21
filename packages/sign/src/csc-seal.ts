// SPDX-License-Identifier: AGPL-3.0-only
// SSRF-safe CSC Cloud HSM signHash client for @ludy/sign (#11286, Wave 37D).
// Uses createPinnedCaFetch (HTTPS-only, public DNS pinning, redirect: 'error') and cryptographically
// verifies the returned raw HSM signature against the configured X.509 leaf certificate public key.
import { X509Certificate, verify as cryptoVerify } from 'node:crypto';
import {
  isCmsSignedDataDer,
  preparePadesSignedAttrs,
  resolveCmsOrWrapRawSignature,
} from './cms-der.ts';
import { defaultPinnedCaFetch } from './http.ts';
import { CaProviderError } from './port.ts';

const CERT_PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export interface CscPinnedSignResult {
  readonly cmsDer: Uint8Array;
  readonly subFilter: 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached';
}

export async function signDigestWithCscPinned(input: {
  cscBaseUrl: string;
  cscCredentialId: string;
  cscApiSecret: string;
  digestSha256: string;
  certPem: string;
  fetchImpl?: typeof fetch | undefined;
}): Promise<CscPinnedSignResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.cscBaseUrl.trim());
  } catch {
    throw new CaProviderError('unsafe_url', 'Invalid CSC Cloud HSM URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new CaProviderError('unsafe_url', 'CSC Cloud HSM URL must use HTTPS without credentials');
  }
  const blocks = input.certPem.match(CERT_PEM_BLOCK_RE)?.map((b) => b.trim()) ?? [];
  if (blocks.length === 0) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM requires an X.509 certificate PEM chain');
  }
  const certs = blocks.map((b) => new X509Certificate(b));
  const chainDer = certs.map((c) => new Uint8Array(c.raw));
  const prepared = preparePadesSignedAttrs({
    digestSha256: input.digestSha256,
    certificateChainDer: chainDer,
  });
  const canonicalSet = Uint8Array.from(prepared.signedAttrsDer);
  canonicalSet[0] = 0x31;

  const hashBase64 = Buffer.from(prepared.signedAttrsSetSha256, 'hex').toString('base64');
  const signUrl = `${parsed.toString().replace(/\/+$/, '')}/csc/v1/signatures/signHash`;
  const fetcher = input.fetchImpl ?? defaultPinnedCaFetch;
  const response = await fetcher(signUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${input.cscApiSecret}`,
    },
    body: JSON.stringify({
      credentialID: input.cscCredentialId,
      hash: [hashBase64],
      hashAlgo: '2.16.840.1.101.3.4.2.1',
      signAlgo: '1.2.840.113549.1.1.11',
    }),
  });

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      throw new CaProviderError('credentials', `CSC Cloud HSM rejected request with HTTP ${response.status}`);
    }
    throw new CaProviderError('unavailable', `CSC Cloud HSM temporary failure HTTP ${response.status}`);
  }

  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const signatures = Array.isArray(json?.signatures) ? json.signatures : [];
  const firstSigB64 = typeof signatures[0] === 'string' ? signatures[0].trim() : '';
  if (!firstSigB64) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM response missing signature bytes');
  }
  const sigBytes = new Uint8Array(Buffer.from(firstSigB64, 'base64'));
  if (isCmsSignedDataDer(sigBytes)) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM returned unverified CMS envelope');
  }
  const leafCert = certs[0]!;
  let valid = false;
  try {
    valid = cryptoVerify('sha256', Buffer.from(canonicalSet), leafCert.publicKey, Buffer.from(sigBytes));
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM signature does not match configured X.509 public key');
  }

  const resolved = await resolveCmsOrWrapRawSignature({
    providerLabel: 'CSC Cloud HSM',
    sigBytes,
    rawChain: undefined,
    inlineChainDer: chainDer,
    signedAttrsDer: prepared.signedAttrsDer,
    loadChainDer: async () => chainDer,
  });
  return {
    cmsDer: resolved.cmsDer,
    subFilter: resolved.subFilter,
  };
}
