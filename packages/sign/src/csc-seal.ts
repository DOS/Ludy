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
const CSC_SIGN_TIMEOUT_MS = 15_000;
const MAX_CSC_RESPONSE_BYTES = 256 * 1024;

function cscSignAlgoForKeyType(keyType: string | undefined): string {
  if (keyType === 'ec') return '1.2.840.10045.4.3.2';
  if (keyType === 'rsa' || keyType === 'rsa-pss') return '1.2.840.113549.1.1.11';
  throw new CaProviderError('invalid_request', `Unsupported CSC certificate key type: ${keyType ?? 'unknown'}`);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CaProviderError('invalid_request', 'CSC Cloud HSM response exceeded maximum size');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new CaProviderError('invalid_request', 'CSC Cloud HSM response exceeded maximum size');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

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
  const leafCert = certs[0]!;
  const signAlgo = cscSignAlgoForKeyType(leafCert.publicKey.asymmetricKeyType);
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CSC_SIGN_TIMEOUT_MS);
  let json: Record<string, unknown> | null = null;
  try {
    const response = await fetcher(signUrl, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${input.cscApiSecret}`,
      },
      body: JSON.stringify({
        credentialID: input.cscCredentialId,
        hash: [hashBase64],
        hashAlgo: '2.16.840.1.101.3.4.2.1',
        signAlgo,
      }),
    });

    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new CaProviderError('credentials', `CSC Cloud HSM rejected request with HTTP ${response.status}`);
      }
      throw new CaProviderError('unavailable', `CSC Cloud HSM temporary failure HTTP ${response.status}`);
    }

    const rawText = await readBoundedText(response, MAX_CSC_RESPONSE_BYTES);
    try {
      json = JSON.parse(rawText) as Record<string, unknown> | null;
    } catch {
      json = null;
    }
  } catch (err) {
    if (err instanceof CaProviderError) throw err;
    if (controller.signal.aborted) {
      throw new CaProviderError('unavailable', 'CSC Cloud HSM request timed out');
    }
    throw new CaProviderError('unavailable', 'CSC Cloud HSM request failed');
  } finally {
    clearTimeout(timer);
  }

  const signatures = Array.isArray(json?.signatures) ? json.signatures : [];
  const firstSigB64 = typeof signatures[0] === 'string' ? signatures[0].trim() : '';
  if (!firstSigB64) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM response missing signature bytes');
  }
  const sigBytes = new Uint8Array(Buffer.from(firstSigB64, 'base64'));
  if (isCmsSignedDataDer(sigBytes)) {
    throw new CaProviderError('invalid_request', 'CSC Cloud HSM returned unverified CMS envelope');
  }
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
