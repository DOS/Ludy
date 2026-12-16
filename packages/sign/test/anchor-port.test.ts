// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/sign HashAnchorProvider port, domain-separated SHA-256 Merkle engine,
// SSRF URL validators, safe explorer URL formatter, and OSS anchor adapters (ADR-0069 Phase 1a).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HASH_ANCHOR_PROVIDER,
  HASH_ANCHOR_KINDS,
  HashAnchorError,
  HttpHashAnchorProvider,
  NoopHashAnchorProvider,
  SandboxHashAnchorProvider,
  assertPublicHttpsAnchorUrl,
  buildMerkleTree,
  createBlindingDigest,
  formatSafeExplorerUrl,
  hashMerkleLeaf,
  hashMerkleNode,
  isHashAnchorKind,
  isSha256Hex,
  verifyMerkleProof,
  type HashAnchorProof,
  type MerkleProofStep,
} from '../src/index.ts';

function sha256Of(label: string): string {
  return createHash('sha256').update(label, 'utf8').digest('hex');
}

describe('HashAnchorKind registry', () => {
  it('exposes the ADR-0069 open anchor kinds and type guard', () => {
    expect(HASH_ANCHOR_KINDS).toEqual([
      'none',
      'opentimestamps',
      'rfc3161_tsa',
      'evm_json_rpc',
      'custom',
    ]);
    for (const kind of HASH_ANCHOR_KINDS) {
      expect(isHashAnchorKind(kind)).toBe(true);
    }
    expect(isHashAnchorKind('dos_chain')).toBe(false);
    expect(isHashAnchorKind('')).toBe(false);
  });
});

describe('Domain-separated SHA-256 Merkle engine', () => {
  it('computes domain-separated leaf (0x00) and internal node (0x01) hashes', () => {
    const d1 = sha256Of('doc-1');
    const d2 = sha256Of('doc-2');

    const expectedLeaf = createHash('sha256')
      .update(Buffer.from([0x00]))
      .update(Buffer.from(d1, 'hex'))
      .digest('hex');
    expect(hashMerkleLeaf(d1)).toBe(expectedLeaf);
    expect(hashMerkleLeaf(d1)).not.toBe(d1);

    const expectedNode = createHash('sha256')
      .update(Buffer.from([0x01]))
      .update(Buffer.from(d1, 'hex'))
      .update(Buffer.from(d2, 'hex'))
      .digest('hex');
    expect(hashMerkleNode(d1, d2)).toBe(expectedNode);

    // Second-preimage resistance: leaf domain (0x00) never equals internal node domain (0x01).
    const leaf1 = hashMerkleLeaf(d1);
    const leaf2 = hashMerkleLeaf(d2);
    const twoLeafTree = buildMerkleTree([d1, d2]);
    expect(twoLeafTree.root).toBe(hashMerkleNode(leaf1, leaf2));
    // Supplying the internal root directly as a single-leaf digest cannot forge the 2-leaf root.
    expect(verifyMerkleProof(twoLeafTree.root, [], twoLeafTree.root)).toBe(false);
  });

  it.each([1, 2, 3, 5, 16])('builds and verifies proofs for all leaves in a %i-leaf tree', (count) => {
    const digests = Array.from({ length: count }, (_, idx) => sha256Of(`envelope-${count}-${idx}`));
    const tree = buildMerkleTree(digests);
    expect(tree.leaves).toHaveLength(count);
    expect(isSha256Hex(tree.root)).toBe(true);

    for (let i = 0; i < count; i += 1) {
      const proof = tree.getProof(i);
      expect(verifyMerkleProof(digests[i]!, proof, tree.root)).toBe(true);
    }
  });

  it('duplicates odd trailing nodes cleanly at every odd level (3 and 5 leaves)', () => {
    const [d0, d1, d2] = [sha256Of('odd-0'), sha256Of('odd-1'), sha256Of('odd-2')] as const;
    const l0 = hashMerkleLeaf(d0);
    const l1 = hashMerkleLeaf(d1);
    const l2 = hashMerkleLeaf(d2);
    const expectedRoot = hashMerkleNode(hashMerkleNode(l0, l1), hashMerkleNode(l2, l2));

    const tree = buildMerkleTree([d0, d1, d2]);
    expect(tree.root).toBe(expectedRoot);
    expect(tree.getProof(2)).toEqual([
      { position: 'right', siblingSha256: l2 },
      { position: 'left', siblingSha256: hashMerkleNode(l0, l1) },
    ]);
    expect(verifyMerkleProof(d2, tree.getProof(2), expectedRoot)).toBe(true);
  });

  it('rejects tampered leaves, tampered siblings, flipped positions, and malformed inputs', () => {
    const digests = [sha256Of('a'), sha256Of('b'), sha256Of('c'), sha256Of('d')];
    const tree = buildMerkleTree(digests);
    const proof0 = tree.getProof(0);

    // Tampered leaf digest
    expect(verifyMerkleProof(sha256Of('tampered'), proof0, tree.root)).toBe(false);

    // Tampered sibling hash
    const tamperedSibling: MerkleProofStep[] = [
      { position: proof0[0]!.position, siblingSha256: sha256Of('fake-sibling') },
      ...proof0.slice(1),
    ];
    expect(verifyMerkleProof(digests[0]!, tamperedSibling, tree.root)).toBe(false);

    // Flipped position
    const flippedPos: MerkleProofStep[] = [
      { position: proof0[0]!.position === 'left' ? 'right' : 'left', siblingSha256: proof0[0]!.siblingSha256 },
      ...proof0.slice(1),
    ];
    expect(verifyMerkleProof(digests[0]!, flippedPos, tree.root)).toBe(false);

    // Malformed inputs return false cleanly without throwing
    expect(verifyMerkleProof('NOT-HEX', proof0, tree.root)).toBe(false);
    expect(verifyMerkleProof(digests[0]!.toUpperCase(), proof0, tree.root)).toBe(false);
    expect(verifyMerkleProof(digests[0]!, proof0, 'short')).toBe(false);
    expect(
      verifyMerkleProof(
        digests[0]!,
        [{ position: 'left', siblingSha256: 'bad' }],
        tree.root,
      ),
    ).toBe(false);
    expect(
      verifyMerkleProof(
        digests[0]!,
        null as unknown as readonly MerkleProofStep[],
        tree.root,
      ),
    ).toBe(false);
  });

  it('validates buildMerkleTree inputs and getProof bounds', () => {
    expect(() => buildMerkleTree([])).toThrow(HashAnchorError);
    expect(() => buildMerkleTree(['A'.repeat(64)])).toThrow(HashAnchorError);
    expect(() => buildMerkleTree(['abc'])).toThrow(HashAnchorError);

    const tree = buildMerkleTree([sha256Of('only')]);
    expect(() => tree.getProof(-1)).toThrow(HashAnchorError);
    expect(() => tree.getProof(1)).toThrow(HashAnchorError);
    expect(() => tree.getProof(0.5)).toThrow(HashAnchorError);

    const blind1 = createBlindingDigest();
    const blind2 = createBlindingDigest();
    expect(isSha256Hex(blind1)).toBe(true);
    expect(isSha256Hex(blind2)).toBe(true);
    expect(blind1).not.toBe(blind2);
  });
});

describe('SSRF URL validator and safe explorer URL formatter', () => {
  it('accepts valid public HTTPS anchor URLs', () => {
    const parsed = assertPublicHttpsAnchorUrl('https://anchor.example.com/v1/batches');
    expect(parsed.origin).toBe('https://anchor.example.com');
    expect(parsed.pathname).toBe('/v1/batches');

    const explicit443 = assertPublicHttpsAnchorUrl('https://tsa.example.org:443/stamp');
    expect(explicit443.hostname).toBe('tsa.example.org');
  });

  it.each([
    'http://anchor.example.com/v1',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'file:///etc/passwd',
    'https://user:pass@anchor.example.com/v1',
    'https://anchor.example.com:8443/v1',
    'https://localhost/v1',
    'https://sub.localhost/v1',
    'https://127.0.0.1/v1',
    'https://127.255.255.254/v1',
    'https://[::1]/v1',
    'https://169.254.169.254/latest/meta-data/',
    'https://[fe80::1]/v1',
    'https://10.0.0.1/v1',
    'https://172.16.0.1/v1',
    'https://172.31.255.255/v1',
    'https://192.168.1.1/v1',
    'https://0.0.0.0/v1',
    'https://[fc00::1]/v1',
    'https://[fd12:3456::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://service.internal/v1',
    'https://printer.local/v1',
    'not-a-url',
    '',
  ])('rejects unsafe SSRF anchor URL: %s', (badUrl) => {
    expect(() => assertPublicHttpsAnchorUrl(badUrl)).toThrow(HashAnchorError);
  });

  it('formats safe HTTPS explorer URLs and encodes txId', () => {
    expect(formatSafeExplorerUrl('https://explorer.example.com/tx/{txId}', '0xabc123')).toBe(
      'https://explorer.example.com/tx/0xabc123',
    );
    expect(formatSafeExplorerUrl('https://explorer.example.com/tx/{txId}', 'tx/with spaces?x=1#y')).toBe(
      'https://explorer.example.com/tx/tx%2Fwith%20spaces%3Fx%3D1%23y',
    );
  });

  it('returns null for unsafe, host-injected, or malformed explorer URL templates', () => {
    expect(formatSafeExplorerUrl('javascript:alert({txId})', '123')).toBeNull();
    expect(formatSafeExplorerUrl('http://explorer.example.com/tx/{txId}', '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://localhost/tx/{txId}', '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://127.0.0.1/tx/{txId}', '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://10.0.0.1/tx/{txId}', '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://user:pass@explorer.example.com/tx/{txId}', '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://{txId}.example.com/tx', 'evil')).toBeNull();
    expect(formatSafeExplorerUrl('https://{txId}@example.com/tx', 'evil')).toBeNull();
    expect(formatSafeExplorerUrl('https://explorer.example.com/static', '123')).toBeNull();
    expect(formatSafeExplorerUrl(null, '123')).toBeNull();
    expect(formatSafeExplorerUrl('https://explorer.example.com/tx/{txId}', null)).toBeNull();
    expect(formatSafeExplorerUrl('https://explorer.example.com/tx/{txId}', '   ')).toBeNull();
  });
});

describe('NoopHashAnchorProvider and SandboxHashAnchorProvider', () => {
  it('NoopHashAnchorProvider returns disabled result without network calls', async () => {
    const provider = new NoopHashAnchorProvider();
    expect(provider.id).toBe('none');
    expect(provider.kind).toBe('none');
    expect(DEFAULT_HASH_ANCHOR_PROVIDER.id).toBe('none');

    const digest = sha256Of('noop-doc');
    const tree = buildMerkleTree([digest]);
    const batch = await provider.anchorBatch(tree.root);
    expect(batch).toEqual({
      providerId: 'none',
      status: 'disabled',
      txId: null,
      blockRef: null,
      merkleRoot: tree.root,
      anchoredAt: null,
      explorerUrlTemplate: null,
    });

    const proof: HashAnchorProof = {
      txId: null,
      blockRef: null,
      merkleRoot: tree.root,
      merkleProof: tree.getProof(0),
      anchoredAt: '2026-12-16T00:00:00.000Z',
      explorerUrlTemplate: null,
    };
    const verified = await provider.verifyAnchor(digest, proof);
    expect(verified).toEqual({
      valid: false,
      merkleProofValid: true,
      onChainChecked: false,
      reason: 'hash_anchor_disabled',
    });
  });

  it('SandboxHashAnchorProvider anchors and verifies deterministically offline', async () => {
    const provider = new SandboxHashAnchorProvider({
      explorerUrlTemplate: 'https://sandbox.example.com/tx/{txId}',
    });
    expect(provider.id).toBe('sandbox');
    expect(provider.kind).toBe('custom');

    const d0 = sha256Of('sbx-0');
    const d1 = sha256Of('sbx-1');
    const tree = buildMerkleTree([d0, d1]);

    const first = await provider.anchorBatch(tree.root);
    const second = await provider.anchorBatch(tree.root);
    expect(first).toEqual(second);
    expect(first.status).toBe('anchored');
    expect(first.txId).toMatch(/^sbx-anchor-[0-9a-f]{32}$/);
    expect(first.blockRef).toMatch(/^block:\d+$/);
    expect(first.anchoredAt).not.toBeNull();
    expect(first.explorerUrlTemplate).toBe('https://sandbox.example.com/tx/{txId}');

    const proof: HashAnchorProof = {
      txId: first.txId,
      blockRef: first.blockRef,
      merkleRoot: tree.root,
      merkleProof: tree.getProof(0),
      anchoredAt: first.anchoredAt!,
      explorerUrlTemplate: first.explorerUrlTemplate,
    };
    expect(await provider.verifyAnchor(d0, proof)).toEqual({
      valid: true,
      merkleProofValid: true,
      onChainChecked: true,
    });

    // Tampered txId fails sandbox verification even with valid Merkle proof
    expect(await provider.verifyAnchor(d0, { ...proof, txId: 'sbx-anchor-tampered' })).toEqual({
      valid: false,
      merkleProofValid: true,
      onChainChecked: true,
      reason: 'sandbox_receipt_mismatch',
    });

    // Tampered digest fails Merkle verification immediately
    expect(await provider.verifyAnchor(sha256Of('wrong'), proof)).toEqual({
      valid: false,
      merkleProofValid: false,
      onChainChecked: false,
      reason: 'invalid_merkle_proof',
    });
  });
});

describe('HttpHashAnchorProvider', () => {
  it('validates endpointUrl, verifyUrl, and explorerUrlTemplate against SSRF on construction', () => {
    expect(() => new HttpHashAnchorProvider({ endpointUrl: 'http://anchor.example.com/v1' })).toThrow(HashAnchorError);
    expect(() => new HttpHashAnchorProvider({ endpointUrl: 'https://127.0.0.1/v1' })).toThrow(HashAnchorError);
    expect(
      () =>
        new HttpHashAnchorProvider({
          endpointUrl: 'https://anchor.example.com/v1',
          verifyUrl: 'https://169.254.169.254/verify',
        }),
    ).toThrow(HashAnchorError);
    expect(
      () =>
        new HttpHashAnchorProvider({
          endpointUrl: 'https://anchor.example.com/v1',
          explorerUrlTemplate: 'javascript:alert({txId})',
        }),
    ).toThrow(HashAnchorError);
  });

  it('sends ONLY { merkleRoot } with redirect: error and validates response shape', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const d0 = sha256Of('http-doc-0');
    const d1 = sha256Of('http-doc-1');
    const tree = buildMerkleTree([d0, d1]);

    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          txId: '0xdeadbeef1234',
          blockRef: 'block:420001',
          merkleRoot: tree.root,
          anchoredAt: '2026-12-16T01:02:03Z',
          explorerUrlTemplate: 'https://explorer.example.com/tx/{txId}',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const provider = new HttpHashAnchorProvider({
      id: 'tsa-custom',
      kind: 'rfc3161_tsa',
      endpointUrl: 'https://tsa.example.com/v1/anchor',
      authHeader: 'Bearer test-token',
      fetch: mockFetch,
    });

    const result = await provider.anchorBatch(tree.root, { idempotencyKey: 'batch-001' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://tsa.example.com/v1/anchor');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.init?.redirect).toBe('error');

    const sentPayload = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
    expect(Object.keys(sentPayload)).toEqual(['merkleRoot']);
    expect(sentPayload.merkleRoot).toBe(tree.root);

    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer test-token');
    expect(headers['idempotency-key']).toBe('batch-001');

    expect(result).toEqual({
      providerId: 'tsa-custom',
      status: 'anchored',
      txId: '0xdeadbeef1234',
      blockRef: 'block:420001',
      merkleRoot: tree.root,
      anchoredAt: '2026-12-16T01:02:03.000Z',
      explorerUrlTemplate: 'https://explorer.example.com/tx/{txId}',
    });
  });

  it('rejects redirects, HTTP errors, malformed JSON, mismatched merkleRoot, and unsafe explorer templates', async () => {
    const root = buildMerkleTree([sha256Of('err-doc')]).root;

    const makeProvider = (mockFetch: typeof fetch) =>
      new HttpHashAnchorProvider({
        endpointUrl: 'https://tsa.example.com/v1/anchor',
        fetch: mockFetch,
      });

    // 302 redirect
    await expect(
      makeProvider(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com' } }))
        .anchorBatch(root),
    ).rejects.toMatchObject({ kind: 'unsafe_url' });

    // HTTP 500 error (must not leak raw body)
    let httpErr: unknown;
    try {
      await makeProvider(async () => new Response('secret internal stack trace', { status: 500 })).anchorBatch(root);
    } catch (err) {
      httpErr = err;
    }
    expect(httpErr).toBeInstanceOf(HashAnchorError);
    expect((httpErr as HashAnchorError).kind).toBe('unavailable');
    expect((httpErr as HashAnchorError).message).not.toContain('secret');

    // Invalid JSON
    await expect(
      makeProvider(async () => new Response('not-json', { status: 200 })).anchorBatch(root),
    ).rejects.toMatchObject({ kind: 'invalid_response' });

    // Mismatched merkleRoot
    await expect(
      makeProvider(
        async () =>
          new Response(
            JSON.stringify({
              txId: 'tx-1',
              merkleRoot: sha256Of('other-root'),
              anchoredAt: '2026-12-16T00:00:00.000Z',
            }),
            { status: 200 },
          ),
      ).anchorBatch(root),
    ).rejects.toMatchObject({ kind: 'invalid_response' });

    // Unsafe explorerUrlTemplate returned by remote server
    await expect(
      makeProvider(
        async () =>
          new Response(
            JSON.stringify({
              txId: 'tx-1',
              merkleRoot: root,
              anchoredAt: '2026-12-16T00:00:00.000Z',
              explorerUrlTemplate: 'javascript:alert({txId})',
            }),
            { status: 200 },
          ),
      ).anchorBatch(root),
    ).rejects.toMatchObject({ kind: 'unsafe_url' });
  });

  
  it('enforces strict explicit UTC/offset ISO-8601 validation for anchoredAt', async () => {
    const root = sha256Of('validation-test-root');

    const runWithTime = async (time: string) => {
      const p = new HttpHashAnchorProvider({
        endpointUrl: 'https://tsa.example.com/v1/anchor',
        fetch: async () => new Response(JSON.stringify({
          txId: 'tx-1',
          merkleRoot: root,
          anchoredAt: time,
        }), { status: 200 })
      });
      return p.anchorBatch(root);
    };

    // Valid formats
    await expect(runWithTime('2026-12-16T00:00:00Z')).resolves.toMatchObject({ anchoredAt: '2026-12-16T00:00:00.000Z' });
    await expect(runWithTime('2026-12-16T07:00:00.123Z')).resolves.toMatchObject({ anchoredAt: '2026-12-16T07:00:00.123Z' });
    await expect(runWithTime('2026-12-16T14:00:00+07:00')).resolves.toMatchObject({ anchoredAt: '2026-12-16T07:00:00.000Z' });
    await expect(runWithTime('2026-12-16T01:30:00-05:30')).resolves.toMatchObject({ anchoredAt: '2026-12-16T07:00:00.000Z' });
    
    // Leap year valid
    await expect(runWithTime('2028-02-29T23:59:59Z')).resolves.toMatchObject({ anchoredAt: '2028-02-29T23:59:59.000Z' });

    // Reject non-leap year
    await expect(runWithTime('2026-02-29T00:00:00Z')).rejects.toMatchObject({ kind: 'invalid_response' });
    // Reject rollover
    await expect(runWithTime('2026-02-30T00:00:00Z')).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(runWithTime('2026-04-31T12:00:00Z')).rejects.toMatchObject({ kind: 'invalid_response' });

    // Reject invalid formats
    await expect(runWithTime('2026-12-16T10:00:00')).rejects.toMatchObject({ kind: 'invalid_response' }); // timezone-less
    await expect(runWithTime('Dec 16, 2026')).rejects.toMatchObject({ kind: 'invalid_response' }); // non-ISO
    await expect(runWithTime('2026-12-16 10:00:00Z')).rejects.toMatchObject({ kind: 'invalid_response' }); // space separator
    await expect(runWithTime('2026-12-16T14:00:00+25:00')).rejects.toMatchObject({ kind: 'invalid_response' }); // invalid offset hours
    await expect(runWithTime('2026-12-16T14:00:00+07:60')).rejects.toMatchObject({ kind: 'invalid_response' }); // invalid offset minutes
  });

  it('verifies locally when verifyUrl is omitted and remotely when verifyUrl is configured', async () => {
    const d0 = sha256Of('verify-doc-0');
    const d1 = sha256Of('verify-doc-1');
    const tree = buildMerkleTree([d0, d1]);
    const proof: HashAnchorProof = {
      txId: 'tx-verify-1',
      blockRef: 'block:99',
      merkleRoot: tree.root,
      merkleProof: tree.getProof(0),
      anchoredAt: '2026-12-16T00:00:00.000Z',
      explorerUrlTemplate: null,
    };

    let fetchCount = 0;
    const localOnly = new HttpHashAnchorProvider({
      endpointUrl: 'https://tsa.example.com/v1/anchor',
      fetch: async () => {
        fetchCount += 1;
        return new Response('{}', { status: 200 });
      },
    });
    expect(await localOnly.verifyAnchor(d0, proof)).toEqual({
      valid: true,
      merkleProofValid: true,
      onChainChecked: false,
    });
    expect(fetchCount).toBe(0);

    // Remote verifyUrl configured
    const remote = new HttpHashAnchorProvider({
      endpointUrl: 'https://tsa.example.com/v1/anchor',
      verifyUrl: 'https://tsa.example.com/v1/verify',
      fetch: async (_input, init) => {
        fetchCount += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).toEqual({
          merkleRoot: tree.root,
          txId: 'tx-verify-1',
          blockRef: 'block:99',
        });
        return new Response(JSON.stringify({ valid: true }), { status: 200 });
      },
    });

    // Invalid Merkle proof short-circuits without calling remote verifyUrl
    expect(await remote.verifyAnchor(sha256Of('tampered'), proof)).toEqual({
      valid: false,
      merkleProofValid: false,
      onChainChecked: false,
      reason: 'invalid_merkle_proof',
    });
    expect(fetchCount).toBe(0);

    // Valid Merkle proof calls remote verifyUrl
    expect(await remote.verifyAnchor(d0, proof)).toEqual({
      valid: true,
      merkleProofValid: true,
      onChainChecked: true,
    });
    expect(fetchCount).toBe(1);
  });
});

describe('isSimulatedSandboxAnchorReceipt', () => {
  it('identifies sandbox receipts correctly', async () => {
    const { isSimulatedSandboxAnchorReceipt } = await import('../src/index.ts');
    expect(isSimulatedSandboxAnchorReceipt({ providerId: 'sandbox' })).toBe(true);
    expect(isSimulatedSandboxAnchorReceipt({ txId: 'sbx-anchor-123' })).toBe(true);
    expect(isSimulatedSandboxAnchorReceipt({ providerId: 'custom', txId: '0xabc' })).toBe(false);
  });
});
