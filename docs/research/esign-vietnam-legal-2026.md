# Vietnam eSign Legal & Compliance Research (2025-2026)

Status: engineering and product compliance research, originally `2026-11-22` (Issue [#4437](https://github.com/DOS/Ludy/issues/4437), Epic [#3318](https://github.com/DOS/Ludy/issues/3318), Plan [#3319](https://github.com/DOS/Ludy/issues/3319)), refreshed `2026-12-18` (Issue [#9931](https://github.com/DOS/Ludy/issues/9931), Wave 34C: Law on E-Commerce `122/2025/QH15` & Decree `248/2026/ND-CP`), synced `2026-12-24` (Issue [#12559](https://github.com/DOS/Ludy/issues/12559), Wave 43 `v26`: Per-Member Personal Remote Signing CA [#12482](https://github.com/DOS/Ludy/issues/12482)/[#12483](https://github.com/DOS/Ludy/issues/12483), Internal Acting-Delegate `KT.`/`TL.` Role Helper [#12487](https://github.com/DOS/Ludy/issues/12487), and Internal Employee Starter Templates [#12488](https://github.com/DOS/Ludy/issues/12488)), synced `2026-12-25` through Batch 99 (`v0.3.99`, LIVE on Production `6d7eadac45bd799fbfd81a464b51b4a3df2aebe0`: Waves 44-50 including [#12560](https://github.com/DOS/Ludy/issues/12560)-[#12564](https://github.com/DOS/Ludy/issues/12564), [#12609](https://github.com/DOS/Ludy/issues/12609)-[#12613](https://github.com/DOS/Ludy/issues/12613), Batch 98 P1 Hardening [#12657](https://github.com/DOS/Ludy/issues/12657) / PR [#12682](https://github.com/DOS/Ludy/pull/12682), [#12697](https://github.com/DOS/Ludy/issues/12697)-[#12701](https://github.com/DOS/Ludy/issues/12701), [#12730](https://github.com/DOS/Ludy/issues/12730)-[#12734](https://github.com/DOS/Ludy/issues/12734), [#12779](https://github.com/DOS/Ludy/issues/12779)-[#12783](https://github.com/DOS/Ludy/issues/12783), [#12809](https://github.com/DOS/Ludy/issues/12809)-[#12814](https://github.com/DOS/Ludy/issues/12814), [#12858](https://github.com/DOS/Ludy/issues/12858)-[#12863](https://github.com/DOS/Ludy/issues/12863), `v33` competitor benchmark PR [#12885](https://github.com/DOS/Ludy/pull/12885) `e87429a3a7`, and Wave 51 LIVE `v34` [#12913](https://github.com/DOS/Ludy/issues/12913) / PR [#12925](https://github.com/DOS/Ludy/pull/12925), Wave 51B [#12915](https://github.com/DOS/Ludy/issues/12915) / PR [#12931](https://github.com/DOS/Ludy/pull/12931), Wave 51E [#12918](https://github.com/DOS/Ludy/issues/12918) / PR [#12933](https://github.com/DOS/Ludy/pull/12933)), and synced `2026-12-26` (Issue [#13043](https://github.com/DOS/Ludy/issues/13043), Wave 54E `v37`, superseding Wave 53E `v36` [#12997](https://github.com/DOS/Ludy/issues/12997) / PR [#13024](https://github.com/DOS/Ludy/pull/13024) and Wave 52E `v35` [#12964](https://github.com/DOS/Ludy/issues/12964) / PR [#12971](https://github.com/DOS/Ludy/pull/12971): recording Batch 99 LIVE, Wave 51 6/6 merged including `dev` items [#12914](https://github.com/DOS/Ludy/issues/12914) / PR [#12934](https://github.com/DOS/Ludy/pull/12934), [#12916](https://github.com/DOS/Ludy/issues/12916) / PR [#12929](https://github.com/DOS/Ludy/pull/12929), [#12917](https://github.com/DOS/Ludy/issues/12917) / PR [#12937](https://github.com/DOS/Ludy/pull/12937) `dbda33749f`, Wave 52-55 IAM Roadmap PR [#12936](https://github.com/DOS/Ludy/pull/12936), Wave 52 Pillar 1 6/6 merged to `dev` `ready-for-prod` awaiting Batch 100: [#12960](https://github.com/DOS/Ludy/issues/12960)-[#12965](https://github.com/DOS/Ludy/issues/12965), Wave 53 Pillar 2 + 5A 6/6 merged to `dev` `ready-for-prod` awaiting Batch 100: [#12993](https://github.com/DOS/Ludy/issues/12993)-[#12998](https://github.com/DOS/Ludy/issues/12998), and Wave 54D confidential-safe `hr_contract` post-seal date sync card [#13042](https://github.com/DOS/Ludy/issues/13042) / PR [#13059](https://github.com/DOS/Ludy/pull/13059)). Informs the owner-approved Slice 5 (`#4437` - `#4443`), Wave 43 (`#12482` - `#12488`), Wave 44 (`#12560` - `#12564`), Wave 45 (`#12609` - `#12613`, `#12657`), Wave 46 (`#12697` - `#12701`), Wave 47 (`#12730` - `#12734`), Wave 48 (`#12779` - `#12783`), Wave 49 (`#12810` - `#12814`), Wave 50 (`#12858` - `#12863`), Wave 51 (`#12913` - `#12918`), Wave 52 (`#12960` - `#12965`), Wave 53 (`#12993` - `#12998`), Wave 54D (`#13042`), and prioritized Wave 52-55 IAM Roadmap architecture recorded in [esign.md](../plan/esign.md) and [esign.vi.md](../plan/esign.vi.md), and frames the formal Vietnamese legal counsel review tracked in [#62](https://github.com/DOS/Ludy/issues/62).

> `[commentary]` **Non-Overclaiming & Counsel Gate (`#62`):** This document summarizes statutory structure for software architecture, honest UI copy, and product scope decisions ([scope.md](../product/scope.md)). It is not legal advice. Before paid pilot billing, Tingee VND checkout, or marketing claims on statutory digital signatures, a licensed Vietnamese lawyer reviews the 7-point checklist in Section 7 under owner-action issue [#62](https://github.com/DOS/Ludy/issues/62).

---

## 1. Law on Electronic Transactions `20/2023/QH15`

Passed by the National Assembly on `2023-06-22` and in force since **`2024-07-01`**, **Law `20/2023/QH15`** replaces the 2005 Law on Electronic Transactions as the foundational statute governing data messages (`thông điệp dữ liệu`), electronic signatures (`chữ ký điện tử`), electronic certificates, and electronic contracts (`hợp đồng điện tử`).

### 1.1 Non-Repudiation & Validity of Electronic Contracts (`Art. 8-12`, `Art. 34-36`)

- **Data-message legal validity (`Art. 8-12`):** Information in a data message cannot be denied legal value solely because it is expressed electronically (`Art. 8`). Where a law requires a document to be in writing (`văn bản`), a data message satisfies that requirement if the information contained therein is accessible and usable for subsequent reference (`Art. 9`), and satisfies integrity/original-form rules when reliably preserved from initial generation (`Art. 10-11`).
- **Electronic contract formation and non-repudiation (`Art. 34-36`):** An electronic contract (`hợp đồng điện tử`) concluded via data messages is legally binding and enforceable; neither party may repudiate execution solely because the contract was concluded electronically (`Art. 34-35`), provided Civil Code (`91/2015/QH13`) capacity, voluntary consent, and subject-matter conditions are met.
- **Freedom to agree on technical signing methods (`Art. 4.2`, `Art. 36.2`):** Unless a specialized statute mandates a specific signature tier (such as tax e-invoices, statutory electronic labor contracts, or notarized real-estate deeds), contracting parties in civil and commercial transactions have full autonomy to agree on the technical means used to express consent and verify integrity.

### 1.2 Electronic Signatures vs Other Electronic Confirmation Methods (`Art. 22-23`)

Law `20/2023/QH15` draws a strict statutory distinction that directly shapes how Ludy eSign names and positions its signing modes:

1. **Three statutory electronic signature categories (`Art. 22.1-22.3`):**
   - **Dedicated electronic signatures (`chữ ký điện tử chuyên dùng`):** created and managed by an agency or organization for its own specialized activities, subject to reliability rules (and NEAC registration when classified as a secure dedicated e-signature `chữ ký điện tử chuyên dùng bảo đảm an toàn`).
   - **Public digital signatures (`chữ ký số công cộng`):** asymmetric cryptographic signatures backed by a digital certificate issued by a licensed public Certificate Authority (`CA`) for commercial/public use (`Art. 22.1(b)`, `Art. 23` - equivalent in legal weight to a wet-ink individual signature and corporate seal where applicable).
   - **Civil-service dedicated digital signatures (`chữ ký số chuyên dùng công vụ`):** issued for state agencies and public officials (outside commercial software scope).
2. **"Other electronic confirmation methods" (`Art. 22.4` - `các hình thức xác nhận khác bằng phương tiện điện tử`):**
   - `Art. 22.4` explicitly classifies electronic confirmation mechanisms that do not meet `Art. 22.1-22.3` cryptographic signature criteria - such as **scanned/drawn/typed signature images, one-time passwords (email/SMS OTP), clickwrap consent checkboxes, PINs, or biometric taps** - as **electronic confirmation methods**, governed by relevant laws and party agreement rather than called statutory digital signatures.

### 1.3 Product Mapping in Ludy eSign

- **Self-contained signing (`Slice 1` - `Slice 4`):** Drawn/typed PNG signatures + explicit electronic transaction consent checkbox (`consent_accepted_at`) + optional 6-digit email OTP ([ADR-0034](../adr/0034-outbound-email.md)) + tamper-evident SHA-256 PDF flattening + hash-chained `crove_sign.signing_event` + standalone `certificate.json` ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md)) operate under **`Art. 22.4` electronic confirmation + `Art. 4.2` / `Art. 34-36` commercial contract autonomy**. This covers everyday OPC/SME commercial quotes, NDAs, SOWs, vendor orders, shared meeting minutes (`#3811`), and project acceptance minutes (`#3812`).
- **Licensed public CA signing (`Slice 2c` org CA + `Wave 43-CA` `#12483` per-member personal CA + `Wave 44C` `#12562` Sandbox walkthrough & dual Org/Member challenge display via `@ludy/sign`):** Integrates licensed Vietnamese Remote Signing CAs (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`, plus end-to-end `Sandbox` testing) for both org-level corporate certificates (`ludy_sign.ca_connection`) and individual workspace-member personal Remote Signing CAs (`ludy_sign.member_ca_connection`, `MACHINERY`, author-only `SECURITY DEFINER` RPCs, `CredentialBroker`-sealed, LIVE on Production `6d7eadac45`), with clear dual Org/Member challenge visibility (`Wave 44C` `#12562` LIVE on Production `6d7eadac45`), embedding detached CMS/PKCS#7 PAdES-LTV signatures for agreements where parties require **`Art. 22.1(b)` / `Art. 23` public digital signatures (`chữ ký số công cộng`)**. Live public CA activation remains gated on external partner credentials and legal sign-off in [#62](https://github.com/DOS/Ludy/issues/62) while Sandbox runs end-to-end.
- **UI wording rule:** Ludy never labels a drawn/typed Slice 1 signature as `"Chữ ký số"` (`Digital signature`); UI copy consistently distinguishes `"Chữ ký điện tử / Xác nhận điện tử"` from `"Chữ ký số PAdES (CA)"`.

---

## 2. Decree `23/2025/ND-CP` on Electronic Signatures & Trust Services

Issued by the Government on `2025-02-21` and effective **`2025-04-10`**, **Decree `23/2025/ND-CP`** implements Law `20/2023/QH15` with technical, operational, and licensing rules for non-government electronic signatures and **Trust Services (`dịch vụ tin cậy`)**.

### 2.1 Regulated Trust Services (`Dịch vụ tin cậy`)

Decree `23/2025/ND-CP` regulates three licensed trust services overseen alongside the National Electronic Authentication Center (`NEAC` - `rootca.gov.vn`):

1. **Timestamping service (`dịch vụ cấp dấu thời gian` - TSA):** cryptographically binding a trusted national time source to a data message.
2. **Data-message authentication service (`dịch vụ chứng thực thông điệp dữ liệu`):** statutory third-party attestation of data-message integrity, origin, and transmission/receipt.
3. **Public digital signature certification service (`dịch vụ chứng thực chữ ký số công cộng`):** issuing and managing X.509 digital certificates for individuals and organizations.

It also governs registration of **secure dedicated electronic signatures (`chữ ký điện tử chuyên dùng bảo đảm an toàn`)** when an organization operates its own closed-loop statutory e-signature system rather than relying on `Art. 22.4` party-agreed confirmation or a public CA.

### 2.2 High Licensing Bar for Operating as a Trust Service Provider (TSP)

Operating any of the three trust services above requires a Ministry license (valid up to **10 years**) with capital-heavy infrastructure requirements:

- **Financial solvency:** a bank deposit at a commercial bank operating in Vietnam of **at least 10 billion VND per 300,000 subscribers, and never less than 10 billion VND** (or equivalent liability insurance / guarantee per statutory terms) to cover subscriber compensation and system handover risks.
- **Information security & infrastructure:** **Level 3 information system security (`an toàn hệ thống thông tin cấp độ 3`)** approval, compliant hardware security modules (`HSM`), redundant domestic data-center operations, and technical connection to NEAC (`rootca.gov.vn`).
- **Qualified personnel:** dedicated full-time personnel holding degrees and certifications in information security, cryptography, or telecommunications.

### 2.3 Why Standard B2B Software Integration Needs No TSP License

- **Ludy's architectural role:** Ludy is open-source (AGPL-3.0) and cloud-hosted B2B Business OS application software (`phần mềm ứng dụng quản trị doanh nghiệp`). Ludy **consumes** licensed CA/TSA APIs (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`) using the customer's own org subscriber credentials (`ludy_sign.ca_connection`) or individual member personal subscriber credentials (`ludy_sign.member_ca_connection`, Wave 43-CA `#12483`, isolated per member with zero cross-member access and clean offboarding/PDPL wipe), and embeds the CA-returned CMS signature/timestamp token into the PDF via `crove-extract`.
- **No certificate issuance or statutory attestation by Ludy:** Because Ludy neither issues digital certificates, sells TSA tokens of its own, nor issues statutory data-message authentication certificates, integrating licensed CA APIs requires **zero TSP license or sublicense**.
- **Strict product guardrail:** Ludy's built-in `certificate.json` and appended PDF summary page are presented strictly as an **application-level cryptographic audit log (`Chứng nhận kiểm toán giao dịch điện tử`)** backed by SHA-256 file hashes and UTC+7 server timestamps, never marketed as a licensed `Decree 23/2025/ND-CP` timestamping (`TSA`) or data-message authentication trust service.

---

## 3. Law on E-Commerce `122/2025/QH15` & Decree `248/2026/ND-CP` (CeCA & Direct Checkout Notification)

**Law on E-Commerce `122/2025/QH15`** and **Decree `248/2026/ND-CP`** (issued `2026-06-30`, effective **`2026-07-01`**) supersede **Decree `85/2021/ND-CP`** and **Decree `52/2013/ND-CP`** on e-commerce. For Ludy eSign and paid `Ludy Cloud` / `DOS.AI` billing, two distinct statutory regimes apply:

### 3.1 Articles 41-44: CeCA (`Dịch vụ chứng thực hợp đồng điện tử`) vs Standard B2B eSign Software

- **High licensing bar for commercial CeCAs (`Articles 41-44`):** Under Decree `248/2026/ND-CP`, operating a commercial e-contract authentication service (`Tổ chức cung cấp dịch vụ chứng thực hợp đồng điện tử` - CeCA) connected to the national e-contract infrastructure requires:
  1. A **pre-existing Trust Service license for data-message authentication (`dịch vụ chứng thực thông điệp dữ liệu`)** under **Article 42** (issued per Decree `23/2025/ND-CP`, carrying the Section 2.2 10B VND deposit and Level 3 security bar);
  2. A **10-year minimum archive** for authenticated e-contract records; and
  3. An approved technical and operational proposal (**Article 44**).
- **Commercial B2B reality for OPCs and SMEs:** Under the Civil Code (`91/2015/QH13`), the Commercial Law (`36/2005/QH11`), and Law `20/2023/QH15`, bilateral commercial contracts (service agreements, quotes, NDAs, purchase orders, acceptance minutes) remain legally valid between the contracting parties **without** routing through a CeCA, whether signed via agreed `Art. 22.4` electronic confirmation or signed directly with licensed `Art. 23` public CA digital signatures (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`).
- **Strict Ludy boundary (NOT a CeCA):** **Ludy eSign is B2B Business OS workflow software, NOT a CeCA.** Ludy **must NOT file the `online.gov.vn` CeCA application** and never claims CeCA accreditation (`Tổ chức chứng thực hợp đồng điện tử`). If enterprise customers later request optional CeCA-axis stamping, it sits alongside `@ludy/sign` as an external licensed provider adapter.

### 3.2 Articles 23-24 & 31: Direct E-Commerce Checkout Notification (Paid `Ludy Cloud` / `DOS.AI` / Tingee VND Gate)

- **Static marketing pages exempt:** Purely informational marketing pages (`ludy.vn`, `ludy.vn/esign`) with no online ordering or payment checkout do **not** trigger e-commerce platform notification.
- **Entity alignment before enabling paid checkout / Tingee VND top-ups:** Before turning on direct online checkout, paid subscriptions, or **Tingee VND credit top-up** on `Ludy Cloud` / `DOS.AI`, the selling legal entity on Terms of Service, checkout screens, and invoices must be aligned:
  - **If `Công ty TNHH DOS` sells (domestic Vietnam entity):** submit a **direct e-commerce platform notification** under **Articles 23-24** via the **National Public Service Portal (`Cổng Dịch vụ công quốc gia`)** to **UBND TP.HCM**.
  - **If `MetaDOS LLC` sells (foreign entity):** evaluate **Article 31** foreign e-commerce platform registration triggers (Vietnamese-language interface, `.vn` domain name, or `>= 100,000` Vietnam transactions/year).
- **Organizational VNeID filing rule:** All company filings on Vietnam public service portals must use an **organizational VNeID (`VNeID tổ chức`)** tied to the **10-digit company tax code (`MST`)**, **never** a personal 12-digit citizen ID (`CCCD`).

---

## 4. Decree `337/2025/ND-CP` (`2025-12-24`) on Electronic Labor Contracts

Issued by the Government on **`2025-12-24`** and effective **`2026-01-01`**, **Decree `337/2025/ND-CP`** implements the Labor Code (`45/2019/QH14`, `Art. 14`) and Law `20/2023/QH15` specifically for **electronic labor contracts (`hợp đồng lao động điện tử`)**.

### 4.1 Five Cumulative Statutory Requirements for Electronic Labor Contracts

Under Decree `337/2025/ND-CP`, an electronic labor contract holds full statutory equivalence to a wet-ink paper labor contract (for labor inspection, BHXH/tax audits, and labor dispute adjudication) only when it satisfies **all five** statutory pillars:

1. **Lawful digital signatures (`chữ ký số`) by both parties:** Both the employer's authorized representative and the employee must sign using a lawful digital signature (`chữ ký số`) under electronic transaction law (for example, corporate CA + employee personal Remote Signing CA / VNeID-linked CA), not a plain drawn/typed image alone.
2. **Trusted timestamp (`dấu thời gian`):** Digital signatures on the electronic labor contract must carry a trusted timestamp (`TSA`) establishing exact execution time and post-signing integrity.
3. **Authentication by a qualified `eContract` provider (`Nhà cung cấp eContract`):** The contract data message must be authenticated on an eContract system meeting Decree `337/2025/ND-CP` technical, security, and trust-service connectivity conditions.
4. **Verified subject identification (`định danh chủ thể`):** Employer and employee identities must be verified against statutory credentials (`CCCD` / `Thẻ căn cước`, **`VNeID` Level 2** electronic identification account, or valid passport/work permit for foreign employees).
5. **Ministry of Home Affairs national platform ID within 24 hours (`Nền tảng hợp đồng lao động điện tử` - `Bộ Nội vụ`):** Within **24 hours** after the final party applies their digital signature, the `eContract` provider must transmit the prescribed contract record to the **National Electronic Labor Contract Platform** managed by the **Ministry of Home Affairs (`Bộ Nội vụ`)** so the contract is assigned an official **national electronic labor contract ID (`mã định danh ID`)**.

### 4.2 Honest Scope & Slice 5a (`#4439`) UX Compliance Notice in Ludy

- **What Ludy supports today:**
  - Strict HR confidentiality (`source_kind = 'hr_contract'`, `owner` / `admin` / `created_by` access only per Slice 2b `A4`).
  - Internal HR and employee documents that are **not** statutory labor contracts under `Art. 14` of the Labor Code (offer letters, multi-document onboarding signing packets via Wave 44A `#12560`, NDA/IP addenda, equipment handover sheets, internal policy/handbook acknowledgements with all-staff compliance tracking & CSV export via Wave 44B `#12561`, internal advance/expense requests, time-bounded internal `KT.`/`TL.` signing authorizations via Wave 43D `#12487` and Wave 43E `#12488`, and CTV/freelance service contracts governed by the Civil Code).
  - Preliminary electronic confirmation or bilateral public CA PAdES signing (`@ludy/sign` org CA + Wave 43-CA `#12483` per-member personal Remote Signing CA + Wave 44C `#12562` Sandbox walkthrough & dual Org/Member challenge display, with Sandbox running end-to-end and live public CAs gated on `#62`) when the employer still executes a wet-ink paper original or archives a paper counterpart.
- **What Ludy does NOT yet perform:** Ludy is not an accredited `Decree 337/2025/ND-CP` `eContract` provider connected to the Ministry of Home Affairs national platform to mint 24-hour national eContract IDs (`mã định danh ID`).
- **Slice 5a (`#4439`) product safeguard:** Every `source_kind = 'hr_contract'` envelope detail view (`/o/$slug/sign/envelopes/$id`) and HR send-to-sign dialog renders a calm, plain-Vietnamese/English legal guidance notice summarizing `Decree 337/2025/ND-CP` (CA + timestamp + licensed eContract authentication + Ministry of Home Affairs national ID) so SME owners and HR managers never mistakenly treat a standalone drawn/OTP envelope as a Ministry-registered statutory electronic labor contract.

---

## 5. Personal Data Protection (`Law 91/2025/QH15`) & Data Localization (`Decree 53/2022/ND-CP`)

### 5.1 Personal Data Protection Law `91/2025/QH15` (`PDPL`, Effective `2026-01-01`)

Passed on `2025-06-26` and effective **`2026-01-01`** (elevating and expanding Vietnam's prior Decree `13/2023/ND-CP` framework), **Law `91/2025/QH15`** governs every stage of personal data processing inside eSign workflows:

- **Personal data categories in `crove_sign`:**
  - **Basic personal data:** signer full name (`signer.name`), email (`signer.email`), phone (`signer.phone`), role title, organization name, User-Agent, and keyed HMAC-SHA256 IP digest (`signer_ip_hash`).
  - **Sensitive / high-care identity documents (Slices 4b & 5e):** handwritten/typed signature images (`signature_storage_key`), citizen ID scans (`CCCD` / `Thẻ căn cước`), Powers of Attorney (`Giấy ủy quyền`), business registration certificates (`Giấy ĐKKD`), and employment terms (`hr_contract`).
- **Architectural controls enforced across Slices 1-5:**
  1. **Explicit, recorded pre-sign consent:** `sign.public.submit` requires explicit opt-in consent (`consent_accepted_at`) before accepting any signature or attachment.
  2. **Zero raw IP or secret persistence:** client IPs are keyed-HMAC hashed (`crove_sign.public_keyed_ip_hash`); raw signing tokens and 6-digit OTPs are never persisted in PostgreSQL or background queues (`token_sha256`, `otp_sha256` only).
  3. **Strict confidentiality & surface exclusion:** `hr_contract` (`owner`/`admin`/`created_by`) and [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) `meeting_minutes` reader scopes are enforced in PostgreSQL RLS, `can_read_sign_file`, Vault Q&A (`#4439`), Playbook checks (`#4442`), and KYC checks (`#4443`), and **completely excluded** from org-wide outbound webhooks (`#4440`), MCP `ludy.read` tools (`#4441`), and external `/api/v1/sign/*` REST keys (`#4441`).
  4. **Deterministic erasure & legal retention (`PERSONAL_DATA_COLUMNS` + `org_purge`):** draft/voided envelopes, expired tokens/OTPs (`sign-cleanup` after 30 days), and Slice 5e `crove_sign.kyc_check` findings (`handling: 'erase'`) purge cleanly, while completed commercial contract evidence uses `keep_legal` subject to `#62` counsel confirmation.
  5. **AI containment ([ADR-0018](../adr/0018-untrusted-content.md)):** every AI call runs through `packages/agent` (`withAiScope` + `metered()`, `tools: []`), never runs on unauthenticated public routes, and remains 100% optional (`AI-off` parity).

### 5.2 Decree `53/2022/ND-CP` (Law on Cybersecurity Data Localization)

- **Commercial hosted service (`Ludy Cloud`):** Under the Law on Cybersecurity (`24/2018/QH14`) and **Decree `53/2022/ND-CP`**, domestic cloud operators providing regulated online services in Vietnam store account, relationship, and user-generated personal data on infrastructure physically located in Vietnam (implemented in the private `crove-cloud` deployment layer per [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), including database, S3-compatible [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) evidence buckets, and AI gateway routing).
- **Self-hosted open-source (`docker compose up`):** Vietnamese OPCs and SMEs self-hosting Ludy on an on-premise server or domestic Vietnam VPS retain 100% local custody of PostgreSQL and blob storage with zero external DOS telemetry.

---

## 6. Vietnam SME Agreement Matrix (What to Use When)

| Agreement / Document Type | Governing Law | Minimum Valid Method in Vietnam | Ludy eSign Tier & UX Guidance |
| :--- | :--- | :--- | :--- |
| **B2B quotes, service contracts, SOWs, NDAs, agency retainers & contract addenda** | Civil Code `2015`, Commercial Law `2005`, Law `20/2023/QH15` (`Art. 4.2`, `22.4`, `34-36`) | Party-agreed electronic confirmation (`Art. 22.4`) or Public CA (`Art. 23`) | **Supported out of the box:** Slice 1-4 draw/type + email OTP + SHA-256 Audit Certificate, or Slice 2c Public CA (`VNPT`, `Viettel`, `MISA`) + Slice 4a `ký nháy` / `stamp` + Wave 44D (`#12563`) & Wave 45A (`#12609`) 1-click renewal/addendum composer with Batch 98 P1 (`#12657`) cross-org upload scope fencing + Wave 45C (`#12611`) Vietnam MST mod-11 check and CCCD role-label guard + Wave 46A (`#12697`) printable A4/A5 desk standee QR poster (zero secret token text leak) & Wave 46C (`#12699`) monthly/quarterly completed contract register CSV & printable audit sheet with SHA-256 verification + Wave 47B (`#12731`) 1-click clone for new counterparty, Wave 47C (`#12732`) envelope audit timeline actor filter & printable/CSV export & Wave 47D (`#12733`) external signer post-sign receipt + Wave 48A-D (`#12779`-`#12782`), Wave 49A-D (`#12810`-`#12813`), Wave 50A-D (`#12859`-`#12862`), and Wave 51B (`#12915`) session-safe ceremony autosave, all LIVE in Batch 99 (`6d7eadac45`), plus Wave 51A (`#12914`) quarterly accountant pack preview & A4 index sheet, Wave 51C (`#12916`) template usage insights, Wave 51D (`#12917`) counterparty history drawer, Wave 52A-D (`#12960`-`#12963`) bulk legacy signed contract onboarding (structured MST, atomic batch confirm, red-stamp scan Vision excluding `hr_contract`/`meeting_minutes`, and Google Drive multi-file import), and Wave 53A-D (`#12993`-`#12996`: `375px` mobile form-first ceremony mode, grouped VN SME web form presets, zero-Word starter A4 PDF auto-reflow, and 1-tap MST auto-fill & tax-status shield with PDPL 12-digit personal-ID guard) on `dev` (`ready-for-prod`). |
| **Project acceptance & handover minutes (`Biên bản nghiệm thu`, `#3812`)** | Commercial Law `2005`, Law `20/2023/QH15` | Party-agreed electronic confirmation or Public CA (supports VAT invoice issuance in `Ludy Kế toán`) | **Supported out of the box:** Slice 3b (`#3812`) -> `Ludy Kế toán` sales invoice draft bridge ([ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md)). |
| **Freelancer / CTV service contracts (`Hợp đồng dịch vụ / CTV`)** | Civil Code `2015` (`Art. 513`), Law `20/2023/QH15` | Party-agreed electronic confirmation + `CCCD` / tax code KYC attachment | **Supported out of the box:** Slice 4b (`#3818`) `attachment` + Slice 4f (`#3822`) CTV starter template + Slice 5e (`#4443`) KYC check. |
| **Internal HR notices, offer letters, onboarding packets, NDA/IP addenda, asset handovers, policy acknowledgements & `KT.`/`TL.` memos** | Internal governance / Civil Code `2015` | Electronic confirmation (`Art. 22.4`) with `hr_contract` confidentiality (or personal Remote Signing CA where desired) | **Supported out of the box:** Slice 2b (`A4` strict `owner`/`admin`/`created_by` access) + Wave 43A-E (`#12484`-`#12488`: workspace team picker, all-staff policy batch, title/dept signature caption, `KT.`/`TL.` acting-delegate helper, and 5 internal employee starter templates) + Wave 44A-B (`#12560`-`#12561`: employee onboarding signing packet sender with Batch 98 P1 `#12657` per-employee starter PDF name verification & fail-closed render guard, and all-staff policy acknowledgement tracker & compliance export) + Wave 54D (`#13042` / PR `#13059`, `dev` `ready-for-prod`: confidential-safe `hr_contract` post-seal probation & expiry date sync card, `owner`/`admin`-only, `0` AI calls). |
| **Statutory Labor Contracts (`Hợp đồng lao động điện tử`, `Art. 14` Labor Code)** | Labor Code `2019`, **Decree `337/2025/ND-CP`** (eff. `2026-01-01`) | Employer & employee **CA digital signatures + TSA timestamp + qualified eContract auth + Ministry of Home Affairs national ID within 24h** | **Compliance banner in Slice 5a (`#4439`):** Ludy displays explicit `Decree 337/2025/ND-CP` guidance on `hr_contract` envelopes; full paperless replacement requires a Ministry-connected eContract channel or paper counterpart. |
| **VAT e-Invoices, Tax, Customs & BHXH Statutory Filings** | Law on Tax Administration, Decree `123/2020/ND-CP` & `70/2025/ND-CP` | Licensed Public CA + GDT/BHXH dedicated transmission (`@ludy/einvoice`) | Handled in **`Ludy Kế toán` / `Ludy Nhân sự`**, never via generic PDF eSign. |
| **Notarized Real Estate, Land Use Rights, Marriage/Inheritance Deeds** | Land Law `2024`, Law on Notarization `2024`, Law `20/2023/QH15` (`Art. 19`) | Statutory notarization / authenticated public registry procedure | **Out of scope** for commercial eSign software. |

---

## 7. Lawyer `#62` Sign-Off Checklist (Owner-Action Gate Before Paid Pilot)

Before enabling paid billing on `Ludy Cloud` eSign, Tingee VND checkout, or publishing legal compliance statements on `ludy.vn/esign`, Vietnamese legal counsel under [#62](https://github.com/DOS/Ludy/issues/62) should review and sign off on these seven concrete items:

1. **Ceremony Consent & `Art. 22.4` Disclosure Wording (`/-/sign`):** Approve the exact Vietnamese and English checkbox text (`"Tôi đồng ý giao dịch và xác nhận tài liệu này bằng phương thức điện tử..."`) so parties unambiguously agree to `Art. 22.4` electronic confirmation and SHA-256 evidence records under Law `20/2023/QH15`.
2. **Audit Certificate Naming under Decree `23/2025/ND-CP`:** Confirm that titling Ludy's appended summary page `"Chứng nhận kiểm toán giao dịch điện tử"` (`Electronic Transaction Audit Certificate`) with an explicit note distinguishing application SHA-256 hashes from licensed `Decree 23/2025/ND-CP` TSA / data-message authentication trust services avoids any regulatory ambiguity.
3. **Decree `337/2025/ND-CP` HR Banner Copy (`Slice 5a`, `#4439`):** Approve the exact `hr_contract` banner copy explaining the 5-pillar statutory requirement (CA + timestamp + qualified eContract provider + VNeID/CCCD identification + 24-hour Ministry of Home Affairs national eContract ID) and clarifying when employers must retain wet-ink originals or use a Ministry-connected eContract provider.
4. **PDPL `Law 91/2025/QH15` Retention vs Erasure (`keep_legal` vs `erase`):** Confirm statutory retention periods (typically 10 years for accounting/commercial vouchers under the Law on Accounting `88/2015/QH13`) allowing `keep_legal` preservation of sealed commercial PDFs and `signing_event` logs when a counterparty requests personal data deletion, while erasing unsealed drafts and Slice 5e `kyc_check` review artifacts on schedule.
5. **PDPL Counterparty Privacy Notice & KYC Attachments (`Slices 4b & 5e`):** Approve the concise privacy notice shown when a signer uploads `CCCD`, `Giấy ủy quyền`, or `Giấy ĐKKD` on `/-/sign`, and confirm whether `Ludy Cloud` acts solely as a **Personal Data Processor (`Bên xử lý dữ liệu cá nhân`)** on behalf of the tenant **Controller (`Bên kiểm soát dữ liệu cá nhân`)** in the `Ludy Cloud` DPA (`Hợp đồng xử lý dữ liệu`).
6. **`Ludy Cloud` DPIA / Cross-Border AI Gateway Filing (`Law 91/2025/QH15` & `Decree 53/2022/ND-CP`):** Confirm domestic Vietnam hosting posture for `crove_sign` PostgreSQL + S3 evidence buckets in `crove-cloud`, and confirm whether tenant-initiated Vy contract analysis (`sign.field_propose`, `sign.clause_summary`, `sign.vault_qa`, `sign.playbook_check`, `sign.kyc_check`) requires a Cross-Border Data Transfer Impact Assessment (`TIA`) when routed to an overseas model endpoint vs a domestic/self-hosted model endpoint.
7. **`Decree 248/2026/ND-CP` E-Commerce & CeCA Alignment (`Articles 23-24`, `31`, and `41-44`) Prior to Paid `Ludy Cloud` / Tingee VND Checkout:** Confirm (a) that Ludy eSign's B2B Business OS workflow software positioning stays outside `Articles 41-44` CeCA licensing (no `online.gov.vn` CeCA filing and no Decree `23/2025/ND-CP` data-message authentication Trust Service license required), and (b) which selling legal entity (`Công ty TNHH DOS` vs `MetaDOS LLC`) is named consistently on Terms, checkout, and invoices before enabling paid `Ludy Cloud` / `DOS.AI` subscriptions or Tingee VND top-ups, together with the required `Articles 23-24` direct e-commerce platform notification via National Public Service Portal (UBND TP.HCM, filed via organizational VNeID with the 10-digit company MST, never a personal 12-digit CCCD) or `Article 31` foreign platform registration review.

---

## 8. Primary Statutory & Regulatory References

- **Law `20/2023/QH15`:** Law on Electronic Transactions (`Luật Giao dịch điện tử`), passed `2023-06-22`, effective `2024-07-01`.
- **Decree `23/2025/ND-CP`:** Government Decree regulating electronic signatures and trust services (`Quy định về chữ ký điện tử và dịch vụ tin cậy`), issued `2025-02-21`, effective `2025-04-10`.
- **Law `122/2025/QH15` & Decree `248/2026/ND-CP`:** Law on E-Commerce (`Luật Thương mại điện tử`) and implementing Government Decree issued `2026-06-30`, effective `2026-07-01`, superseding Decree `85/2021/ND-CP` and Decree `52/2013/ND-CP` (`Articles 23-24` direct e-commerce platform notification, `Article 31` foreign platform registration, `Articles 41-44` CeCA e-contract authentication licensing).
- **Decree `337/2025/ND-CP`:** Government Decree regulating electronic labor contracts (`Quy định về hợp đồng lao động điện tử`), issued `2025-12-24`, effective `2026-01-01`.
- **Law `91/2025/QH15`:** Law on Personal Data Protection (`Luật Bảo vệ dữ liệu cá nhân`), passed `2025-06-26`, effective `2026-01-01`.
- **Decree `53/2022/ND-CP`:** Government Decree detailing a number of articles of the Law on Cybersecurity (`24/2018/QH14`), issued `2022-08-15`.
- **Commercial Law `36/2005/QH11` (`Art. 301`) & Civil Code `91/2015/QH13`:** commercial contractual penalty cap (`<= 8%` of breached obligation value) and general contract validity rules referenced in Ludy Slice 5d (`#4442`) default SME playbook rules.
