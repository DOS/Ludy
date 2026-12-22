// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37D opt-in BYO PDF Document Sealing boundary (#11286):
//   - CredentialVault encryption/decryption round-trip with zero plaintext leakage
//   - X.509 certificate metadata extraction & expired certificate rejection
//   - Key/cert mismatch and corrupt PKCS#12 rejection
//   - CSC Cloud HSM HTTPS & SSRF URL blocking + signHash detached CMS assembly
//   - Local key detached CAdES-BES CMS assembly
//   - Expiry classification (<= 30d warning) & deterministic Vy Vietnamese/English explainer (100% AI-off parity)
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CredentialVault,
  EgressError,
  fileKey,
  generateVaultKey,
  parseVaultKey,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { buildDeterministicSealExplanation, classifySealCertExpiry, computeSigningEventHash } from '@ludy/mod-sign';
import { cmsHasCadesSignedAttrs, isCmsSignedDataDer, preparePadesSignedAttrs } from '@ludy/sign';
import {
  assertSafeCscBaseUrl,
  openOrgSealCredential,
  parseAndValidateSealCertPem,
  sealOrgSealCredential,
  signDigestWithCscCloudHsm,
  signDigestWithLocalSealKey,
  validatePkcs12Bundle,
} from '../src/sign-seal-config.ts';
import { runSignPdfSealCscJob, runSignPdfSealJob, type SignWorkerDeps } from '../src/sign-worker.ts';

function derLen(n: number): Uint8Array {
  if (n < 0x80) return new Uint8Array([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  const len = derLen(content.byteLength);
  const out = new Uint8Array(1 + len.byteLength + content.byteLength);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.byteLength);
  return out;
}

function derCat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function derUtcTime(date: Date): Uint8Array {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function generateSelfSignedCertPair(daysValid: number): { certPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));

  const sha256RsaAlg = derTag(
    0x30,
    derCat(
      derTag(0x06, new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])),
      derTag(0x05, new Uint8Array(0)),
    ),
  );
  const cnAttr = derTag(
    0x31,
    derTag(
      0x30,
      derCat(
        derTag(0x06, new Uint8Array([0x55, 0x04, 0x03])),
        derTag(0x0c, Buffer.from('Ludy Test AATL Seal', 'utf8')),
      ),
    ),
  );
  const nameDer = derTag(0x30, cnAttr);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + Math.max(1, daysValid) * 86_400_000);
  const validityDer = derTag(0x30, derCat(derUtcTime(notBefore), derUtcTime(notAfter)));
  const versionDer = derTag(0xa0, derTag(0x02, new Uint8Array([0x02])));
  const serialDer = derTag(0x02, new Uint8Array([0x01, 0x23, 0x45, 0x67]));
  const tbsDer = derTag(0x30, derCat(versionDer, serialDer, sha256RsaAlg, nameDer, validityDer, nameDer, spkiDer));
  const sig = new Uint8Array(cryptoSign('sha256', Buffer.from(tbsDer), privateKey));
  const sigBitString = derTag(0x03, derCat(new Uint8Array([0x00]), sig));
  const certDer = derTag(0x30, derCat(tbsDer, sha256RsaAlg, sigBitString));
  const b64 = Buffer.from(certDer).toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
  return { certPem, privateKeyPem };
}

describe('BYO PDF Document Sealing boundary (#11286)', () => {
  it('encrypts and decrypts BYO seal credentials via CredentialVault without leaking plaintext', () => {
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const orgId = '01900000-0000-7000-8000-0000000000aa';
    const secret = 'csc-super-secret-bearer-token-9988';

    const sealed = sealOrgSealCredential(
      vault,
      orgId,
      'csc',
      { mode: 'csc', cscApiSecret: secret },
      '9988',
    );
    expect(sealed.hint).toBe('csc_****9988');
    expect(sealed.envelopeBase64).not.toContain(secret);

    const opened = openOrgSealCredential(vault, orgId, sealed.keyId, sealed.envelopeBase64);
    expect(opened.mode).toBe('csc');
    expect(opened.cscApiSecret).toBe(secret);

    // Cross-org decryption must fail because AAD binds orgId.
    expect(() =>
      openOrgSealCredential(vault, '01900000-0000-7000-8000-0000000000bb', sealed.keyId, sealed.envelopeBase64),
    ).toThrow();
  });

  it('parses valid X.509 metadata, rejects expired certs, rejects corrupt PKCS#12, and rejects key mismatch', () => {
    const { certPem, privateKeyPem } = generateSelfSignedCertPair(365);
    const meta = parseAndValidateSealCertPem(certPem, new Date());
    expect(meta.subject).toContain('Ludy Test AATL Seal');
    expect(meta.issuer).toContain('Ludy Test AATL Seal');
    expect(meta.serial.length).toBeGreaterThan(0);

    // Simulate clock after cert expiry -> must throw SIGN_SEAL_CERT_EXPIRED.
    const farFuture = new Date(Date.now() + 400 * 86_400_000);
    expect(() => parseAndValidateSealCertPem(certPem, farFuture)).toThrow(/hết hạn/i);

    // Corrupt PKCS#12 bytes rejected.
    expect(() =>
      validatePkcs12Bundle({
        pkcs12Base64: Buffer.from('not-a-valid-pkcs12').toString('base64'),
        pkcs12Passphrase: 'wrong',
      }),
    ).toThrow(/PKCS#12/i);

    // Mismatched private key rejected.
    const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() =>
      validatePkcs12Bundle({
        certPem,
        privateKeyPem: otherKey,
      }),
    ).toThrow(/không khớp/i);

    // Matching PEM pair succeeds and produces valid CAdES-BES detached CMS SignedData.
    const validated = validatePkcs12Bundle({ certPem, privateKeyPem });
    expect(validated.certMeta?.serial).toBe(meta.serial);

    const digestSha256 = createHash('sha256').update('sample-pdf-byte-range').digest('hex');
    const signed = signDigestWithLocalSealKey({ digestSha256, certPem, privateKeyPem });
    expect(signed.subFilter).toBe('ETSI.CAdES.detached');
    expect(isCmsSignedDataDer(signed.cmsDer)).toBe(true);
    expect(cmsHasCadesSignedAttrs(signed.cmsDer)).toBe(true);
  });

  it('enforces HTTPS and blocks SSRF/private hosts on CSC Cloud HSM URLs and signs via signHash', async () => {
    for (const bad of [
      'http://cs-try.ssl.com',
      'https://127.0.0.1/csc',
      'https://localhost/csc',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/csc',
      'https://192.168.1.10/csc',
      'https://user:pass@cs-try.ssl.com',
      'https://cs-try.ssl.com:8443/csc',
    ]) {
      expect(() => assertSafeCscBaseUrl(bad)).toThrow();
    }
    expect(assertSafeCscBaseUrl('https://cs-try.ssl.com/')).toBe('https://cs-try.ssl.com');
    expect(assertSafeCscBaseUrl('https://cs-try.ssl.com:443/')).toBe('https://cs-try.ssl.com');

    const { certPem, privateKeyPem } = generateSelfSignedCertPair(180);
    const certMeta = parseAndValidateSealCertPem(certPem);
    const digestSha256 = createHash('sha256').update('csc-pdf-byte-range').digest('hex');
    const prepared = preparePadesSignedAttrs({ digestSha256, certificateChainDer: certMeta.chainDer });
    const canonicalSet = Uint8Array.from(prepared.signedAttrsDer);
    canonicalSet[0] = 0x31;

    const seenUrls: string[] = [];
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer csc-token-xyz');
      const body = JSON.parse(String(init?.body ?? '{}')) as { hash: string[] };
      expect(Buffer.from(body.hash[0]!, 'base64').toString('hex')).toBe(prepared.signedAttrsSetSha256);
      // Real CSC signHash signs the SHA-256 digest of canonicalSet with the HSM private key.
      const sig = cryptoSign('sha256', Buffer.from(canonicalSet), privateKeyPem);
      return new Response(JSON.stringify({ signatures: [sig.toString('base64')] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const result = await signDigestWithCscCloudHsm({
      cscBaseUrl: 'https://cs-try.ssl.com',
      cscCredentialId: 'cred-123',
      cscApiSecret: 'csc-token-xyz',
      digestSha256,
      certPem,
      fetchImpl: mockFetch,
    });
    expect(seenUrls).toEqual(['https://cs-try.ssl.com/csc/v1/signatures/signHash']);
    expect(isCmsSignedDataDer(result.cmsDer)).toBe(true);
    expect(cmsHasCadesSignedAttrs(result.cmsDer)).toBe(true);

    // Mismatched HSM key signature must be rejected with SIGN_SEAL_CSC_SIGNATURE_MISMATCH (422).
    const wrongKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem,
        fetchImpl: async () => {
          const badSig = cryptoSign('sha256', Buffer.from(canonicalSet), wrongKeyPem);
          return new Response(JSON.stringify({ signatures: [badSig.toString('base64')] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_SIGNATURE_MISMATCH', status: 422 });

    // Permanent CSC auth failure (401) maps to 422 DomainError; EgressError('blocked') propagates as EgressError.
    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'revoked-token',
        digestSha256,
        certPem,
        fetchImpl: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_AUTH_OR_CONFIG', status: 422 });

    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem,
        fetchImpl: async () => {
          throw new EgressError('blocked', 'private ip');
        },
      }),
    ).rejects.toBeInstanceOf(EgressError);

    // Missing certPem fails before making any HTTP call; CMS envelopes and transient 503 are classified accurately.
    let calledOnMissingCert = false;
    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem: '',
        fetchImpl: async () => {
          calledOnMissingCert = true;
          return new Response('{}', { status: 200 });
        },
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_CERT_REQUIRED', status: 422 });
    expect(calledOnMissingCert).toBe(false);

    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem,
        fetchImpl: async () =>
          new Response(JSON.stringify({ signatures: [Buffer.from(result.cmsDer).toString('base64')] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_SIGNATURE_MISMATCH', status: 422 });

    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem,
        fetchImpl: async () => new Response('upstream unavailable', { status: 503 }),
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_FAILED', status: 503 });

    // HTTP 3xx redirect must fail permanently (422) rather than retrying as 503.
    await expect(
      signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: 'csc-token-xyz',
        digestSha256,
        certPem,
        fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://other.example.test' } }),
      }),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_URL_BLOCKED', status: 422 });

    // API secret containing CR/LF must be rejected before header construction without leaking the secret.
    const leakySecret = 'top-secret-token\r\nX-Injected: 1';
    try {
      await signDigestWithCscCloudHsm({
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-123',
        cscApiSecret: leakySecret,
        digestSha256,
        certPem,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      });
      expect.unreachable('expected invalid secret to throw');
    } catch (err) {
      expect(err).toMatchObject({ code: 'SIGN_SEAL_CSC_AUTH_OR_CONFIG', status: 422 });
      expect(String(err)).not.toContain('top-secret-token');
    }
  });

  it('delegates CSC-mode envelopes from sign-pdf-seal to sign-pdf-seal-csc and handles retries/fallback (#11801)', async () => {
    const orgId = '01900000-0000-7000-8000-0000000000cc';
    const envelopeId = '01900000-0000-7000-8000-0000000000dd';
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const { certPem, privateKeyPem } = generateSelfSignedCertPair(180);
    const certMeta = parseAndValidateSealCertPem(certPem);
    const sealedCred = sealOrgSealCredential(
      vault,
      orgId,
      'csc',
      { mode: 'csc', cscApiSecret: 'csc-worker-secret', certPem },
      '0001',
    );
    const blobs = new Map<string, Uint8Array>();
    const store: BlobStore = {
      async put(key, bytes) {
        const copy = Uint8Array.from(bytes);
        blobs.set(key, copy);
        return `content:${createHash('sha256').update(copy).digest('hex')}`;
      },
      async get(key) {
        const found = blobs.get(key);
        if (!found) throw new Error(`blob not found: ${key}`);
        return Uint8Array.from(found);
      },
      async delete(key) {
        blobs.delete(key);
      },
    };
    const sourcePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    const sourceSha256 = createHash('sha256').update(sourcePdf).digest('hex');
    const sourceKey = fileKey(orgId, sourceSha256);
    const sourceGeneration = await store.put(sourceKey, sourcePdf, 'application/pdf');
    // Placeholder and final CMS-embedded PDFs share the same ByteRange slices [0..8] + [12..20]
    // while differing in the embedded signature slot [8..12] so ByteRange digest verification passes.
    const prepPdf = Buffer.from('%PDF-1.40000\n%%EOF!\n', 'ascii');
    const cmsEmbeddedPdf = Buffer.from('%PDF-1.4ABCD\n%%EOF!\n', 'ascii');
    const cmsEmbeddedSha256 = createHash('sha256').update(cmsEmbeddedPdf).digest('hex');
    const prepDigestSha256 = createHash('sha256')
      .update(prepPdf.subarray(0, 8))
      .update(prepPdf.subarray(12, 20))
      .digest('hex');

    const completedAtIso = '2027-06-01T00:00:00.000Z';
    const eventHash = computeSigningEventHash({
      orgId,
      envelopeId,
      signerId: null,
      hostUserId: null,
      seq: 1,
      eventType: 'envelope_created',
      actorType: 'member',
      actorId: null,
      actorLabel: 'Owner',
      ipHash: null,
      userAgent: null,
      documentSha256: sourceSha256,
      prevEventHash: null,
      payloadJson: {},
      occurredAt: completedAtIso,
    });

    const sealJobData = {
      envelope: {
        id: envelopeId,
        title: 'CSC Test Contract',
        status: 'completed',
        sealStatus: 'pending',
        pageCount: 1,
        sourceStorageKey: sourceKey,
        sourceGeneration,
        sourceSha256,
        completedAtIso,
      },
      signers: [
        {
          id: '01900000-0000-7000-8000-0000000000ee',
          routing_order: 1,
          signer_role: 'signer',
          role_label: 'Signer',
          name: 'Test Signer',
          email: 'signer@example.test',
          delivery_mode: 'email',
          require_email_otp: false,
          status: 'signed',
          signed_at: completedAtIso,
          otp_verified_at: null,
          signature_kind: 'type',
          signer_ip_hash: null,
          created_at: completedAtIso,
        },
      ],
      fields: [],
      events: [
        {
          org_id: orgId,
          envelope_id: envelopeId,
          seq: 1,
          event_type: 'envelope_created',
          signer_id: null,
          host_user_id: null,
          actor_type: 'member',
          actor_id: null,
          actor_label: 'Owner',
          ip_hash: null,
          user_agent: null,
          document_sha256: sourceSha256,
          prev_event_hash: null,
          payload_json: {},
          event_hash: eventHash,
          occurred_at: completedAtIso,
        },
      ],
      documents: [],
    };
    const cscConfig = {
      enabled: true,
      mode: 'csc',
      label: 'Org CSC Seal',
      cscBaseUrl: 'https://cs-try.ssl.com',
      cscCredentialId: 'cred-worker-1',
      credentialKeyId: sealedCred.keyId,
      credentialEnvelopeBase64: sealedCred.envelopeBase64,
      certValidUntil: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    };

    const executedCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
    const extractCalls: string[] = [];
    let embedCallCount = 0;
    const makeDeps = (overrides: Partial<SignWorkerDeps> = {}): SignWorkerDeps => ({
      workerDb: {} as SignWorkerDeps['workerDb'],
      runtime: {
        appOn: async () => true,
        query: async (name: string) => {
          if (name === 'sign.envelope.seal_job_data') return sealJobData;
          if (name === 'sign.seal_config.system_get') return cscConfig;
          return null;
        },
        execute: async (name: string, input: Record<string, unknown>) => {
          executedCommands.push({ name, input });
          if (name === 'kernel.file.ingest') return { fileId: `file-${executedCommands.length}` };
          return {};
        },
      } as unknown as SignWorkerDeps['runtime'],
      store,
      extract: {
        extract: async (kind: string) => {
          extractCalls.push(kind);
          if (kind === 'pdf_seal') {
            return { ok: true, sealedPdfBase64: sourcePdf.toString('base64') };
          }
          if (kind === 'pdf_embed_cms') {
            embedCallCount += 1;
            const outPdf = embedCallCount % 2 === 1 ? prepPdf : cmsEmbeddedPdf;
            return { ok: true, pdfBase64: outPdf.toString('base64'), byteRange: [0, 8, 12, 8] as const };
          }
          return { ok: false, code: 'unsupported', message: 'unexpected' };
        },
      } as unknown as SignWorkerDeps['extract'],
      broker: vault,
      ...overrides,
    });

    // 1. sign-pdf-seal delegates CSC-mode envelopes to sign-pdf-seal-csc with zero extract/seal_complete calls.
    const delegated: Array<{ orgId: string; envelopeId: string }> = [];
    const delegatedRes = await runSignPdfSealJob(
      makeDeps({
        enqueueCscSeal: async (o, e) => {
          delegated.push({ orgId: o, envelopeId: e });
        },
      }),
      { orgId, envelopeId },
    );
    expect(delegatedRes).toEqual({ status: 'delegated_csc' });
    expect(delegated).toEqual([{ orgId, envelopeId }]);
    expect(extractCalls).toEqual([]);
    expect(executedCommands).toEqual([]);

    // 2. Missing enqueueCscSeal callback throws rather than silently sealing as self-signed.
    await expect(runSignPdfSealJob(makeDeps(), { orgId, envelopeId })).rejects.toThrow(/enqueueCscSeal/);

    // 3. sign-pdf-seal-csc rethrows transient 503 when finalAttempt is false (for pg-boss retry).
    let cscAttempts = 0;
    embedCallCount = 0;
    await expect(
      runSignPdfSealCscJob(
        makeDeps({
          finalAttempt: false,
          cscFetchImpl: async () => {
            cscAttempts += 1;
            return new Response('upstream unavailable', { status: 503 });
          },
        }),
        { orgId, envelopeId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_FAILED', status: 503 });
    expect(cscAttempts).toBe(1);
    expect(executedCommands).toEqual([]);

    // 4. On finalAttempt: true, transient 503 falls back cleanly to $0 self-signed seal and completes.
    embedCallCount = 0;
    const fallbackRes = await runSignPdfSealCscJob(
      makeDeps({
        finalAttempt: true,
        cscFetchImpl: async () => new Response('upstream unavailable', { status: 503 }),
      }),
      { orgId, envelopeId },
    );
    expect(fallbackRes.status).toBe('sealed');
    expect(executedCommands.some((c) => c.name === 'sign.envelope.seal_complete')).toBe(true);
    const fallbackIngest = executedCommands.find(
      (c) => c.name === 'kernel.file.ingest' && c.input.source === 'sign_sealed',
    );
    expect(fallbackIngest?.input.sha256).toBe(sourceSha256);

    // 5. Happy path: valid CSC HSM signature embeds CMS (2 pdf_embed_cms calls) and ingests the CMS-sealed PDF.
    executedCommands.length = 0;
    extractCalls.length = 0;
    embedCallCount = 0;
    const prepared = preparePadesSignedAttrs({
      digestSha256: prepDigestSha256,
      certificateChainDer: certMeta.chainDer,
    });
    const canonicalSet = Uint8Array.from(prepared.signedAttrsDer);
    canonicalSet[0] = 0x31;
    const happyRes = await runSignPdfSealCscJob(
      makeDeps({
        finalAttempt: false,
        cscFetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { hash: string[] };
          expect(Buffer.from(body.hash[0]!, 'base64').toString('hex')).toBe(prepared.signedAttrsSetSha256);
          const sig = cryptoSign('sha256', Buffer.from(canonicalSet), privateKeyPem);
          return new Response(JSON.stringify({ signatures: [sig.toString('base64')] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
      { orgId, envelopeId },
    );
    expect(happyRes.status).toBe('sealed');
    expect(extractCalls.filter((k) => k === 'pdf_embed_cms')).toHaveLength(2);
    const happyIngest = executedCommands.find(
      (c) => c.name === 'kernel.file.ingest' && c.input.source === 'sign_sealed',
    );
    expect(happyIngest?.input.sha256).toBe(cmsEmbeddedSha256);
  });

  it('classifies expiry <= 30 days as expiring_soon and provides 100% deterministic Vietnamese explainer', () => {
    const now = new Date('2027-06-01T00:00:00.000Z');
    expect(classifySealCertExpiry(null, now)).toEqual({ daysUntilExpiry: null, expiryStatus: 'none' });
    expect(classifySealCertExpiry('2027-05-31T23:59:59.000Z', now)).toEqual({
      daysUntilExpiry: 0,
      expiryStatus: 'expired',
    });
    expect(classifySealCertExpiry('2027-06-15T00:00:00.000Z', now)).toEqual({
      daysUntilExpiry: 14,
      expiryStatus: 'expiring_soon',
    });
    expect(classifySealCertExpiry('2028-06-01T00:00:00.000Z', now)).toEqual({
      daysUntilExpiry: 366,
      expiryStatus: 'valid',
    });

    const viExplain = buildDeterministicSealExplanation(
      {
        configured: false,
        mode: 'self_signed',
        enabled: false,
        label: null,
        cscBaseUrl: null,
        cscCredentialId: null,
        credentialConfigured: false,
        credentialHint: null,
        certSubject: null,
        certIssuer: null,
        certSerial: null,
        certValidFrom: null,
        certValidUntil: null,
        daysUntilExpiry: null,
        expiryStatus: 'none',
        updatedAt: null,
      },
      'vi',
    );
    expect(viExplain.summary).toContain('0đ');
    expect(viExplain.adobeTrustStatus).toContain('AATL');
    expect(viExplain.renewalSteps.length).toBeGreaterThanOrEqual(3);
  });
});
