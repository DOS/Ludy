# Reusable Verification, Hash Anchor, and Calm Workspace Components

This guide catalogs the shared UI components, pure frontend helpers, and open-source backend primitives originally built in Ludy eSign (`apps/app/src/components/sign/`, `apps/app/src/lib/`, and `@ludy/sign`) so every Ludy product line (**Accounting**, **HRM**, **Projects**, **Notes/Meetings**, **CRM/Marketing**, and **eSign**) can reuse them instead of rebuilding verification, anchoring, or calm-workspace patterns.

See also [DESIGN.md](../../DESIGN.md) (sections 5.7, 5.8, and 9), [ADR-0013](../adr/0013-evidence-storage-and-integrity.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [ADR-0030](../adr/0030-composition-root.md), and [ADR-0069](../adr/0069-esign-open-hash-anchor-provider.md).

## 1. Offline SHA-256 Verification & Proof Card

Use these modules whenever an app lets users verify a sealed PDF, invoice, payslip, or audit pack offline in the browser (`0` file bytes leave the browser).

### Exact import paths

- **UI components:** `apps/app/src/components/sign/sign-verify-proof-card.tsx`
  - `SignVerifyProofCard` (`SignVerifyProofCardProps`, `SignVerifyProofVerdict`)
  - `SignVerifyStepsStrip` (`SignVerifyStepsStripProps`)
- **Pure visual & receipt helpers:** `apps/app/src/lib/sign-verify-visual.ts`
  - `normalizeSha256Hex(hash)`
  - `splitSha256Blocks(hash)` (splits a 64-char hex digest into 8 readable 8-char blocks)
  - `compareSha256Fingerprints(computed, expected)` (returns `Sha256FingerprintComparison` with `matched`, `blocks`, and `firstMismatchIndex`)
  - `resolveVerifyStepStatus(input)` (returns `VerifyStepStatus` for the 3-step strip: pick file, compute SHA-256 locally, match certificate)
  - `buildVerifyProofText(input)` (generates bilingual `vi`/`en` plain-text receipt for 1-click clipboard copy)
- **Web Crypto browser hashing:** `apps/app/src/lib/sign-hash.ts`
  - `hashFileSha256(file: File): Promise<string>`
  - `sha256Hex(input: ArrayBuffer | Uint8Array): Promise<string>`
  - `copyTextToClipboard(value: string): Promise<boolean>`

### Copy-pasteable usage

```tsx
import { SignVerifyProofCard, SignVerifyStepsStrip } from '../components/sign/sign-verify-proof-card.tsx';
import { hashFileSha256 } from '../lib/sign-hash.ts';
import { resolveVerifyStepStatus } from '../lib/sign-verify-visual.ts';
import type { SignHashAnchorReceipt } from '../lib/sign-anchor-display.ts';

// 1. Compute SHA-256 locally in the browser (0 bytes uploaded).
const computedSha256 = await hashFileSha256(selectedFile);

// 2. Compute deterministic 3-step progress state.
const steps = resolveVerifyStepStatus({
  hasFile: Boolean(selectedFile),
  computing,
  hasComputedSha256: Boolean(computedSha256),
  hasFileError: Boolean(fileError),
  checking,
  hasVerdict: Boolean(verdict),
  verdictMatched: verdict ? verdict.matched : null,
  hasCheckError: Boolean(checkError),
});

// 3. Render the 3-step strip and printable/copyable Proof Card.
<SignVerifyStepsStrip steps={steps} />;
<SignVerifyProofCard
  scopeKey={documentId}
  steps={steps}
  showStepsStrip={false}
  fileName={selectedFile?.name ?? null}
  computedSha256={computedSha256}
  certificateCode={certificateCode}
  verdict={verdict}
  verifiedAt={verifiedAt}
  anchorReceipt={anchorReceipt as SignHashAnchorReceipt | null}
  onReset={handleReset}
/>;
```

## 2. Optional Independent Hash Anchor UI (ADR-0069)

`SignVerifyProofCard` embeds `SignVerifyAnchorBlock` automatically when `anchorReceipt` is passed. You can also render `SignVerifyAnchorBlock` standalone inside an audit drawer or evidence panel.

### Exact import paths

- **UI component:** `apps/app/src/components/sign/sign-verify-anchor-block.tsx`
  - `SignVerifyAnchorBlock` (`SignVerifyAnchorBlockProps`)
- **Pure display & URL sanitization helpers:** `apps/app/src/lib/sign-anchor-display.ts`
  - `SIGN_HASH_ANCHOR_PROVIDER_KINDS`, `SignHashAnchorProviderKind` (`'none' | 'opentimestamps' | 'rfc3161_tsa' | 'evm_json_rpc' | 'custom'`)
  - `SIGN_HASH_ANCHOR_STATUSES`, `SignHashAnchorStatus` (`'pending' | 'anchored' | 'failed' | 'skipped'`)
  - `SignHashAnchorReceipt` (`providerId`, `providerKind`, `status`, `txId`, `blockRef`, `merkleRoot`, `anchoredAt`, `explorerUrl`)
  - `shouldDisplayAnchorReceipt(receipt)` (returns `false` for `null`, `providerKind === 'none'`, `failed`, or `skipped`)
  - `sanitizeAnchorExplorerUrl(rawUrl)` (strict `https://` public-host validator; rejects `javascript:`, `http:`, `data:`, credentials, loopback, link-local, RFC 1918 private IPs, and single-label hosts)
  - `truncateAnchorHex(value, head?, tail?)` (formats long hex values as `head...tail` for display while copying the full raw value)
  - `formatAnchorProviderLabel(receipt, locale)` (calm Web2 provider label, zero crypto jargon)
  - `formatAnchorTimestampSafe(value, formatter)`
  - `buildAnchorProofSummaryLines(receipt, locale)` (appends anchor metadata and the Vietnam legal complement note to plain-text verification receipts when `status === 'anchored'`)

### UI rules

- **Hidden when unanchored:** when `providerKind === 'none'` or no receipt is anchored/pending, `SignVerifyAnchorBlock` returns `null` with zero warning banners or broken placeholders.
- **100% Web2 invisible UX:** never ask users to connect wallets, sign transactions, or read crypto jargon.
- **Always validate external links:** never render an anchor explorer `href` without passing it through `sanitizeAnchorExplorerUrl`.

## 3. Open Hash Anchor Provider Port & Merkle Engine (ADR-0069, planned / landing in `#9179`)

> **Status note:** `packages/sign/src/anchor-port.ts` and its `@ludy/sign` re-exports are **planned** and currently landing in `#9179` (ADR-0069 Phase 1a). Do not import these backend symbols until `#9179` merges to `dev`; the frontend components in sections 1, 2, and 4 are already merged and ready to import today.

Once `#9179` merges, any backend module storing SHA-256 evidence under [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) can batch digests and anchor Merkle roots through the vendor-neutral `@ludy/sign` port (`packages/sign/src/anchor-port.ts`, re-exported from `packages/sign/src/index.ts`).

### Planned exports (`@ludy/sign`, tracked in `#9179`)

- **Types & port interface:**
  - `HashAnchorKind` (`'none' | 'opentimestamps' | 'rfc3161_tsa' | 'evm_json_rpc' | 'custom'`)
  - `MerkleProofStep`, `HashAnchorProof`, `HashAnchorBatchResult`, `HashAnchorVerifyResult`
  - `HashAnchorProvider` (`id`, `kind`, `anchorBatch(merkleRoot, opts?)`, `verifyAnchor(digest, proof, opts?)`)
- **Pure domain-separated SHA-256 Merkle engine:**
  - `hashMerkleLeaf(digestHex)` (`SHA256(0x00 || raw32Bytes)`)
  - `hashMerkleNode(leftHex, rightHex)` (`SHA256(0x01 || left32Bytes || right32Bytes)`)
  - `buildMerkleTree(digests)` (validates 64-char lowercase hex digests, returns `{ root, leaves, getProof(index) }`)
  - `verifyMerkleProof(digestHex, proof, expectedRoot)` (deterministic proof check, rejects malformed inputs without throwing)
- **URL & SSRF guards:**
  - `formatSafeExplorerUrl(template, txId)` (allows only public `https://` templates and encodes `{txId}`)
  - `assertPublicHttpsAnchorUrl(rawUrl)` (blocks non-`https:`, embedded credentials, loopback, link-local, RFC 1918 private networks, metadata IPs, and IPv6 private/ULA ranges)
- **Built-in OSS providers (zero DOS dependencies):**
  - `NoopHashAnchorProvider` (`id: 'none'`, `kind: 'none'`): default out of the box; performs zero network calls.
  - `SandboxHashAnchorProvider` (`id: 'sandbox'`, `kind: 'custom'`): deterministic offline provider for CI and unit/E2E tests.
  - `HttpHashAnchorProvider`: SSRF-hardened generic HTTPS adapter sending only `{ merkleRoot }` with bounded timeout and `redirect: 'error'`.

### OSS vs Ludy Cloud wiring

- In open-source `DOS/Ludy` (`AGPL-3.0`), `SIGN_HASH_ANCHOR_PROVIDER` defaults to `none` so `docker compose up` runs 100% standalone with zero DOS services or RPC dependencies.
- Self-hosters may configure an open-standard provider (`opentimestamps`, `rfc3161_tsa`, `evm_json_rpc`, or `custom` via `HttpHashAnchorProvider`).
- Private Ludy Cloud plugs in its **DOS Chain Anchor Adapter** through the composition root ([ADR-0030](../adr/0030-composition-root.md)) without adding any DOS dependency to `DOS/Ludy`.

## 4. Calm Workspace, Vietnamese Search & Accessibility Patterns (Waves 25 to 28)

### 4.1 3-pane full-screen document studio

- **Components:** `SignPrepareStudio` and `SignFieldPalettePanel` (`apps/app/src/components/sign/sign-prepare-studio.tsx`), paired with `PdfPageThumbnailsRail` (`apps/app/src/components/sign/pdf-page-thumbnails-rail.tsx`).
- **Layout contract:** keep the center PDF/document canvas dominant, group actions into compact 2-column icon tiles in the left palette with zero verbose helper paragraphs, and keep page navigation in a slim thumbnail rail.

### 4.2 Vietnamese diacritic-folding instant search

- **Helper:** `apps/app/src/lib/sign-template-filter.ts`
  - `foldVietnameseText(input: string): string` (maps `đ`/`Đ` to `d`, strips NFD combining marks, lowercases, and collapses whitespace)
  - `computeTemplateFilterCounts`, `filterAndSortTemplates`, `suggestTemplateQuickMatch`
- **Example:**

```ts
import { foldVietnameseText } from '../lib/sign-template-filter.ts';

const needle = foldVietnameseText(query); // "hop dong" matches "Hợp đồng lao động"
const matches = rows.filter((row) => foldVietnameseText(row.title).includes(needle));
```

### 4.3 1-glance progress and readiness bars

- `SignSentProgressHero` (`apps/app/src/components/sign/sign-sent-progress-hero.tsx`): compact recipient/step progress header for sent documents or multi-approver items.
- `SignSettingsReadinessBar` (`apps/app/src/components/sign/sign-settings-readiness-bar.tsx`): compact configuration checklist bar for app settings hubs.
- `SignBulkProgressStrip` (`apps/app/src/components/sign/sign-bulk-progress-strip.tsx`): compact batch progress summary for bulk sends, imports, or payroll runs.

### 4.4 Mandatory accessibility invariants

Every reused or new verification and workspace component must preserve these three invariants:

1. **`aria-disabled` + synchronous busy `useRef`:** while an async copy, submit, or download action is running, set `aria-disabled={busy}` and guard re-entry with a synchronous `useRef<boolean>` instead of setting `disabled={true}` or unmounting the focused button, so keyboard focus is never dropped.
2. **Empty-on-mount polite live region:** mount `<p role="status" aria-live="polite" aria-atomic="true" className="sr-only">{announcement}</p>` empty on initial render and populate it only after user-triggered outcomes (append `\u00A0` when repeating an identical message so VoiceOver re-announces it).
3. **44px mobile touch targets:** give buttons, chips, and icon controls `min-h-11` (or `max-md:min-h-11`) on phone viewports to meet WCAG 2.2 touch-target sizing.

## 5. Security, Privacy & Legal Guardrails

- **Strict HTTPS public-host validation:** every anchor endpoint URL and explorer link must pass `assertPublicHttpsAnchorUrl` (backend) and `sanitizeAnchorExplorerUrl` (frontend). Block `http:`, `javascript:`, `data:`, embedded credentials, loopback, link-local, RFC 1918 private IPs, and cloud metadata endpoints.
- **Zero DOS dependencies in OSS:** never hardcode DOS Chain RPC URLs, contract addresses, signing keys, or private SDKs in `DOS/Ludy`.
- **Zero PII on-chain:** only one-way 32-byte SHA-256 digests and domain-separated Merkle roots leave the org. Never anchor titles, PDF bytes, signer names, emails, phone numbers, CCCD/tax IDs, amounts, or org identifiers.
- **Confidential document opt-out:** `hr_contract` and `meeting_minutes` default to opt-out from external hash anchoring unless an org explicitly opts in via org-level policy. Even when opted in, only the opaque leaf digest enters a Merkle batch (single-leaf batches include a random 32-byte blinding leaf).
- **One write path & tenant isolation:** anchor receipts live in tenant-scoped tables with `(org_id, id)` primary keys and `ludy_kernel.apply_tenant_rls`, and every state write runs through `Runtime.execute()`.
- **Honest Vietnam legal boundary:** hash anchoring provides mathematical, tamper-evident proof of existence and integrity. It complements and **never replaces** licensed Vietnamese public CA digital signatures (`VNPT SmartCA`, `Viettel MySign`, `MISA WeSign`) or statutory TSA timestamps under Law `20/2023/QH15`, Decree `23/2025/ND-CP`, and Decree `337/2025/ND-CP`.

## 6. Cross-App Reuse Matrix

| Ludy App | What to verify or anchor | Reusable components & helpers | Privacy / policy notes |
| :--- | :--- | :--- | :--- |
| **Accounting** (`Ludy Tài chính`) | Sealed e-invoices, payment vouchers, tax/audit handover packs | `SignVerifyProofCard`, `SignVerifyAnchorBlock`, `hashFileSha256`, `buildMerkleTree` (landing in `#9179`), `SignSettingsReadinessBar` | Anchor only the pack's `sha256` digest; keep XML/PDF contents and monetary amounts strictly inside tenant storage (`ADR-0013`). |
| **HRM** (`Ludy Nhân sự`) | Electronic labor contracts, signed payslips, onboarding packets | `SignVerifyProofCard`, `SignVerifyStepsStrip`, `foldVietnameseText`, `SignBulkProgressStrip` | `hr_contract` defaults to hash-anchor **opt-out**; preserve strict HR visibility (`owner`, `admin`, creator) and Vietnam Decree `337/2025/ND-CP` CA/TSA wording. |
| **Projects** (`Ludy Cộng tác`) | Client deliverable sign-offs, acceptance protocols (`biên bản nghiệm thu`) | `SignVerifyProofCard`, `SignVerifyAnchorBlock`, `SignSentProgressHero`, `HashAnchorProvider` (landing in `#9179`) | Reuse `SignSentProgressHero` for multi-stakeholder sign-off progress and `SignVerifyProofCard` for client-side PDF verification. |
| **Notes / Meetings** (`Ludy Cộng tác`) | Signed meeting minutes, board/shareholder resolutions | `SignVerifyProofCard`, `foldVietnameseText`, `SignVerifyAnchorBlock` | `meeting_minutes` defaults to hash-anchor **opt-out**; enable only under explicit org policy with zero titles or attendee names leaving the org. |
| **CRM / Marketing** (`Ludy Engage`) | Accepted quotes, sales order confirmations, partner agreements | `SignVerifyProofCard`, `SignVerifyAnchorBlock`, `foldVietnameseText`, `SignPrepareStudio` | Reuse `foldVietnameseText` for instant Vietnamese quote/template filtering and `SignVerifyProofCard` on customer-facing verification links. |
| **eSign** (`Ludy eSign`) | Sealed envelopes, audit certificates, bulk send batches, templates | All components and `@ludy/sign` anchor port primitives | Canonical reference implementation (`docs/plan/esign.md`, `ADR-0069`). |
