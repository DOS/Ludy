# 0069. Open Hash Anchor Provider Interface (OSS) and Ludy Cloud DOS Chain Adapter

- Status: **Accepted** (authored on `2026-12-15` for [#9036](https://github.com/DOS/Ludy/issues/9036); owner approved on `2026-12-16` for [#9179](https://github.com/DOS/Ludy/issues/9179)).
- Date: 2026-12-15
- Deciders: owner (JOY).
- Issues: [#9036](https://github.com/DOS/Ludy/issues/9036), [#9179](https://github.com/DOS/Ludy/issues/9179).
- Builds on: [ADR-0007](0007-tenancy-and-context.md), [ADR-0013](0013-evidence-storage-and-integrity.md), [ADR-0027](0027-oss-core-and-crove-cloud.md), [ADR-0030](0030-composition-root.md), [AGENTS.md](../../AGENTS.md), and [scope.md](../product/scope.md).
- Plan: [esign.md](../plan/esign.md), [esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md).
- Vietnamese owner summary: [0069-esign-open-hash-anchor-provider.vi.md](0069-esign-open-hash-anchor-provider.vi.md).

## Context and problem statement

Ludy eSign (`modules/sign`) seals every completed signing envelope into a flattened PDF with a SHA-256 digest (`sealed_sha256`), generates an independent Audit Certificate PDF, stores evidence under [ADR-0013](0013-evidence-storage-and-integrity.md), and provides a public verification page at `/sign/verify` (including Slice 91's visual SHA-256 fingerprint comparison and printable verification proof card). For licensed digital signatures, `@ludy/sign` (`packages/sign/src/port.ts`) defines a pluggable Vietnamese public Certificate Authority (CA) port (`VNPT SmartCA`, `Viettel MySign`, `MISA WeSign`).

For B2B disputes, audits, or long-term contract archiving, counterparties sometimes ask for an independent, third-party proof of existence showing that a sealed PDF's SHA-256 digest already existed at a specific point in time and could not have been backdated even by the platform operator or the tenant's own database administrator.

Anchoring cryptographic digests (or periodic Merkle roots of digests) to an external append-only ledger or timestamping network solves this problem, and **Ludy Cloud** can offer zero-friction anchoring on **DOS Chain** for hosted tenants. However, introducing hash anchoring naively would create four serious risks:
1. **Breaking open-source independence:** Coupling `DOS/Ludy` (AGPL-3.0) to DOS Chain RPC endpoints, wallets, or proprietary SDKs would violate [AGENTS.md](../../AGENTS.md) and [ADR-0027](0027-oss-core-and-crove-cloud.md), breaking standalone `docker compose up`.
2. **Degrading SME user experience:** Exposing crypto wallets, gas fees, or synchronous chain latency to Vietnamese OPC/SME senders and signers would add friction and cause signing ceremonies to fail when an external RPC is slow.
3. **Misstating Vietnam legal compliance:** Presenting blockchain anchoring as a legal substitute for licensed public CA digital signatures or statutory Time Stamping Authority (TSA) timestamps would violate Vietnam's electronic transaction framework (`Law 20/2023/QH15`, `Decree 23/2025/ND-CP`, and `Decree 337/2025/ND-CP`).
4. **Leaking confidential contract data:** Writing document titles, signer identities, amounts, or raw unhashed metadata to any external ledger would violate tenant privacy, confidentiality boundaries (`hr_contract`, `meeting_minutes`), and Vietnam's PDPL (`Law 91/2025/QH15`).

We need an open, vendor-neutral **Hash Anchor Provider** port in open-source Ludy eSign (`AGPL-3.0`) that stays disabled by default (`none`), supports open-standard self-hosted providers, and lets private **Ludy Cloud** plug in a **DOS Chain Anchor Adapter** through the composition root ([ADR-0030](0030-composition-root.md)) without any DOS dependency in the open-source core.

## Decision drivers

1. **Strict OSS vs Ludy Cloud boundary ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)):** Open-source Ludy (`docker compose up`) must run 100% standalone with zero DOS services, zero DOS Chain keys, and zero external RPC dependencies.
2. **100% Web2 invisible UX:** Senders and signers never connect wallets, sign crypto transactions, or pay gas. Signing and PDF sealing never block or fail if an external anchor provider is unreachable.
3. **Honest Vietnam legal positioning:** Hash anchoring provides mathematical, tamper-evident proof of existence and integrity that complements, and never replaces, licensed public CA digital signatures and statutory TSA timestamps.
4. **Zero PII on-chain and strict tenancy:** Only one-way SHA-256 digests and Merkle roots ever leave the org; confidential envelopes (`hr_contract`, `meeting_minutes`) default to opt-out; receipts are tenant-isolated with RLS (`ludy_kernel.apply_tenant_rls`) and SSRF-safe worker egress (`QUEUE_EGRESS`).
5. **Near-zero unit cost at scale:** Periodic Merkle batching amortizes one external anchor transaction across many sealed envelopes, keeping Cloud anchoring cost negligible.

## Decision

### 1. Strict OSS vs Ludy Cloud boundary and `HashAnchorProvider` interface

Define a vendor-neutral, pluggable `HashAnchorProvider` port in `@ludy/sign` (future `packages/sign/src/anchor-port.ts`), following Ludy's erasable TypeScript rules (`erasableSyntaxOnly`, const objects with union types, zero enums) and wired through `createKernel` ([ADR-0030](0030-composition-root.md)):

```ts
export const HASH_ANCHOR_KINDS = [
  'none',
  'opentimestamps',
  'rfc3161_tsa',
  'evm_json_rpc',
  'custom',
] as const;
export type HashAnchorKind = (typeof HASH_ANCHOR_KINDS)[number];

export interface MerkleProofStep {
  readonly position: 'left' | 'right';
  readonly siblingSha256: string;
}

export interface HashAnchorBatchResult {
  readonly providerId: string;
  readonly txId: string;
  readonly blockRef: string | null;
  readonly merkleRoot: string;
  readonly anchoredAt: string; // ISO-8601 UTC timestamp
  readonly explorerUrlTemplate: string | null;
}

export interface HashAnchorVerifyResult {
  readonly valid: boolean;
  readonly merkleProofValid: boolean;
  readonly onChainChecked: boolean;
  readonly reason?: string;
}

export interface HashAnchorProvider {
  readonly id: string;
  readonly kind: HashAnchorKind;
  anchorBatch(merkleRoot: string, opts?: { readonly idempotencyKey: string }): Promise<HashAnchorBatchResult>;
  verifyAnchor(digest: string, proof: {
    readonly merkleRoot: string;
    readonly steps: readonly MerkleProofStep[];
    readonly txId: string | null;
    readonly blockRef: string | null;
  }): Promise<HashAnchorVerifyResult>;
}
```

Configuration and adapter ownership:
- **Open-source default (`SIGN_HASH_ANCHOR_PROVIDER=none`):** Out of the box, `defaultAdapters(config)` registers the `none` provider, which performs no outbound network calls and requires zero extra environment variables. `docker compose up` stays 100% standalone.
- **Open-standard self-host providers (OSS):** Self-hosters may configure open-standard adapters implemented in OSS (such as OpenTimestamps, an RFC 3161 TSA server, or a user-supplied custom EVM-compatible RPC endpoint) with zero DOS dependency.
- **Private Ludy Cloud adapter (DOS Chain):** The private Ludy Cloud repository supplies the **DOS Chain Anchor Adapter** via its own composition-root entrypoint (`createKernel` adapter override). It is enabled for Ludy Cloud tenants and batches sealed SHA-256 digests into periodic Merkle roots submitted to DOS Chain for near-zero gas and transaction cost. Open-source `DOS/Ludy` never imports from Ludy Cloud and contains no DOS Chain RPC URLs, contract addresses, or signing keys.

### 2. 100% Web2 invisible UX and asynchronous post-seal anchoring

Hash anchoring is completely invisible during signing and never sits on the critical path of envelope completion:
- **Zero crypto UX:** Senders and signers never connect wallets, install extensions, manage keys, sign chain transactions, or pay gas.
- **Non-blocking post-seal worker:** Envelope completion (`status = 'completed'`, `seal_status = 'sealed'`), Audit Certificate generation, and completion emails finish immediately when `ludy-extract` seals the PDF. Anchoring runs asynchronously afterwards in a background worker (`ludy_jobs` / `pg-boss`) using idempotent batch keys and bounded exponential retries. If the anchor provider is slow, rate-limited, or temporarily offline, signing and PDF downloads still succeed 100%.
- **Optional Proof Card and Audit Certificate display:**
  - When a tenant has a completed anchor receipt for an envelope, the **Audit Certificate PDF** and the public **`/sign/verify` Proof Card (Slice 91)** optionally render a clean **"Independent Hash Anchor"** section displaying:
    - Provider display name (e.g., open-standard TSA/OpenTimestamps or DOS Chain on Ludy Cloud),
    - Transaction ID (`tx_id`) and block reference (`block_ref`),
    - Deterministic Merkle inclusion proof status (verified locally against `sealed_sha256` and `merkle_root`),
    - An optional verification QR code / deep link built from a validated HTTPS `explorer_url_template`.
  - When `SIGN_HASH_ANCHOR_PROVIDER=none`, when the envelope opted out, or before an async batch completes, the block is omitted cleanly without warning banners or broken placeholders.

### 3. Vietnam legal positioning (complement, never replace)

Ludy eSign maintains strict legal clarity under Vietnam's electronic transaction laws ([esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md)):
- **What hash anchoring provides:** Independent, mathematical, tamper-evident proof of existence and content integrity (demonstrating that a specific sealed PDF digest existed at or before a recorded block/timestamp and has not been modified).
- **What hash anchoring NEVER replaces:**
  - Licensed Vietnamese public Certificate Authority (CA) digital signatures (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign` / `MISA WeSign`),
  - Statutory Time Stamping Authority (TSA) timestamps, or
  - Qualified `eContract` authentication and Ministry of Home Affairs (`Bộ Nội vụ`) submission requirements.
- **Regulatory boundary:** Under Law on Electronic Transactions `20/2023/QH15` (`Art. 4.2`, `Art. 22.4`, `Art. 34-36`), Decree `23/2025/ND-CP`, and Decree `337/2025/ND-CP` (electronic labor contracts), hash anchoring is strictly a complementary integrity layer. UI copy, Audit Certificates, `/sign/verify` Proof Cards, and marketing pages must never claim that a hash anchor substitutes for a licensed CA digital signature or statutory TSA timestamp.

### 4. Privacy, tenancy, cryptographic, and security invariants

1. **One-way digests only (zero PII on-chain):**
   - Only 32-byte SHA-256 digests (`sealed_sha256`) and periodic SHA-256 Merkle roots (`merkle_root`) leave the organization.
   - ZERO contract text, PDF bytes, document titles, signer names, emails, phone numbers, CCCD/tax IDs, monetary amounts, or org names ever touch any external blockchain, RPC endpoint, or public ledger.
2. **Confidential envelope protection (`hr_contract` and `meeting_minutes`):**
   - Envelopes with `source_kind IN ('hr_contract', 'meeting_minutes')` default to **opt-out** (excluded from hash anchoring) and are gated by explicit org-level policy.
   - Even when an organization explicitly opts in, only the opaque leaf hash participates in a Merkle batch; no `source_kind`, `org_id`, or `envelope_id` metadata is ever transmitted externally.
3. **Merkle tree domain separation and single-leaf privacy:**
   - Leaf nodes use domain-separated hashing `SHA-256(0x00 || sealed_sha256_bytes)` and internal nodes use `SHA-256(0x01 || left_bytes || right_bytes)` to prevent Merkle second-preimage attacks.
   - A batch containing a single envelope includes a random 32-byte blinding leaf so the published `merkle_root` is never directly equal to the raw `sealed_sha256`.
4. **Non-PII receipt schema (`ludy_sign.envelope_anchor_receipt`, planned for Phase 1):**
   - Dedicated tenant table in `ludy_sign` following [AGENTS.md](../../AGENTS.md) and [ADR-0007](0007-tenancy-and-context.md):
     - `org_id uuid NOT NULL`
     - `id uuid NOT NULL DEFAULT gen_random_uuid()`
     - `PRIMARY KEY (org_id, id)`
     - `envelope_id uuid NOT NULL` (tenant-scoped reference to `ludy_sign.envelope` via `(org_id, envelope_id)`, zero cross-module hard FKs)
     - `sealed_sha256 text NOT NULL` (64-character lowercase hex digest)
     - `provider_id text NOT NULL`
     - `tx_id text`
     - `block_ref text`
     - `merkle_root text NOT NULL`
     - `merkle_proof_json jsonb NOT NULL`
     - `anchored_at timestamptz`
     - `explorer_url_template text` (must pass strict HTTPS URL template validation; rejects `javascript:`, `data:`, non-HTTPS schemes, and private/loopback hosts)
     - `status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'anchored', 'failed'))`
     - `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()` (with `ludy_kernel.set_updated_at()`)
   - Tenant RLS enabled via `ludy_kernel.apply_tenant_rls('ludy_sign', 'envelope_anchor_receipt')`; login roles own nothing.
   - Every receipt state write executes through `Runtime.execute()` (one write path) and emits an `audit_event`.
5. **SSRF-safe worker egress (`QUEUE_EGRESS`):**
   - Follow eSign's two-stage worker isolation pattern (mirroring Slice 5b webhooks):
     - Stage 1 (`sign-anchor-sweep`, `QUEUE_EGRESS: 'none'`): queries eligible sealed envelopes in Postgres, builds the domain-separated Merkle tree, and enqueues opaque `{ batchId, merkleRoot }` jobs.
     - Stage 2 (`sign-anchor-submit`, explicit allowlisted `QUEUE_EGRESS`): calls `provider.anchorBatch(merkleRoot)` over SSRF-checked HTTPS (blocking loopback, link-local, RFC 1918 private networks, and cloud metadata IPs for any user-configured RPC/TSA URL) and records receipts through `Runtime.execute()`.
   - Anchor provider credentials (such as custom RPC keys or Cloud DOS Chain signer keys) are never stored in tenant tables or source code; they are injected via environment/secret management or `CredentialBroker` outside the database.

### 5. Phased delivery roadmap

1. **Phase 1 (OSS, `DOS/Ludy`):**
   - Add `HashAnchorProvider` port interface in `packages/sign/src/anchor-port.ts` with the default `none` adapter and at least one open-standard adapter (OpenTimestamps or RFC 3161 TSA / generic EVM JSON-RPC) wired through `createKernel`.
   - Ship the `ludy_sign.envelope_anchor_receipt` migration (with tenant RLS, `modules/sign/src/manifest.ts` registration, and `rls-matrix` invariant coverage).
   - Ship the two-stage async post-seal worker (`sign-anchor-sweep` and `sign-anchor-submit`) with `hr_contract` / `meeting_minutes` opt-out and `QUEUE_EGRESS` SSRF guards.
   - Render the optional **"Independent Hash Anchor"** block on the Audit Certificate PDF and `/sign/verify` Proof Card (Slice 91) when a receipt is anchored.
2. **Phase 2 (Ludy Cloud, private repository):**
   - Implement the private **DOS Chain Anchor Adapter** in the Ludy Cloud composition root.
   - Run the periodic Merkle batching worker across Ludy Cloud tenants so many sealed digests share a single DOS Chain transaction at near-zero unit cost.
   - Wire validated public DOS Chain explorer deep links (`explorer_url_template`) and verification QR codes onto Proof Cards and Audit Certificates.

## Alternatives considered

1. **Embed DOS Chain SDK and RPC client directly in open-source `DOS/Ludy`:**
   - Rejected. Violates [AGENTS.md](../../AGENTS.md) and [ADR-0027](0027-oss-core-and-crove-cloud.md), breaks `docker compose up` independence, and couples the AGPL core to a private Cloud infrastructure component.
2. **Anchor each sealed envelope synchronously during the signing HTTP request:**
   - Rejected. Introduces external RPC latency and availability risk into the signing ceremony, causing user-visible failures if the chain or TSA is temporarily unreachable, and increases per-envelope transaction cost compared to Merkle batching.
3. **Require signers or senders to sign with a Web3 wallet:**
   - Rejected. Completely incompatible with Vietnamese OPC/SME workflows ([scope.md](../product/scope.md)); violates the 100% Web2 invisible UX principle.
4. **Store envelope metadata (title, signer emails, or org name) on-chain for convenience:**
   - Rejected. Permanently leaks confidential business and personal data on an immutable ledger, violating PDPL (`Law 91/2025/QH15`) and Ludy's confidentiality boundaries.
5. **Market blockchain hash anchoring as a replacement for Vietnam CA digital signatures:**
   - Rejected. Legally inaccurate under `Law 20/2023/QH15`, `Decree 23/2025/ND-CP`, and `Decree 337/2025/ND-CP`, and creates regulatory risk for SME customers.

## Consequences

- **Benefits:**
  - Open-source Ludy (`AGPL-3.0`) remains 100% standalone on `docker compose up` while offering a clean, standards-friendly hash anchoring seam.
  - Ludy Cloud tenants gain zero-friction, tamper-evident DOS Chain hash anchoring with zero crypto UX and near-zero amortized cost via Merkle batching.
  - Strong privacy, tenancy, and SSRF guarantees protect confidential agreements (`hr_contract`, `meeting_minutes`) and prevent PII leakage.
  - Clear legal positioning keeps Ludy eSign aligned with Vietnamese CA and TSA regulations.
- **Tradeoffs:**
  - Because anchoring is asynchronous and batched periodically, a freshly sealed PDF's Audit Certificate downloaded immediately after completion may not yet contain the anchor receipt until the next Merkle batch settles (the `/sign/verify` Proof Card and subsequent Audit Certificate downloads reflect the receipt as soon as anchoring finishes).
  - Self-hosters who enable an external open-standard provider (RFC 3161 TSA, OpenTimestamps, or custom EVM RPC) are responsible for operating or paying for their chosen endpoint.
