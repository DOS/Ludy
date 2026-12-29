# Product scope: OPC and SME first, AI-first

The owner decided this on 2026-10-31 and on 2026-11-02, amended the geographic scope on 2026-12-21 to unlock Global Mode (`ludy.so`), and aligned positioning on 2026-12-30 to Global Open-Source OPC and SME first. [AGENTS.md](../../AGENTS.md) carries the short version of this gate; this page has the detail. [DESIGN.md](../../DESIGN.md) section 1 says how the AI part looks on screen, [global-mode-v1.md](../plan/global-mode-v1.md) specifies Global Mode v1, and [ai-first-reference-study.md](../research/ai-first-reference-study.md) records what the leading products do.

Ludy is an open-source Business OS for one-person companies (OPCs, including solo founders and household businesses) and small and medium businesses (SMEs) globally, never Vietnam-only (owner decision 2026-12-30). Vietnam receives light priority in practical areas such as local connectors, apps, compliance/localization modules, and initial market focus (for example: Zalo/ZNS, VietQR/SePay/Tingee, Vietnamese e-invoicing, TT133/TT99 accounting, tax, and payroll). Never filter out or defer global OPC/SME core features (such as Microsoft 365/Outlook, CalDAV, multi-timezone, multi-currency, or global messaging channels) just because they are less common in Vietnam. The core features they use every week come first, and AI does the work inside each of them:

- **Vietnam Mode (`localization_pack = 'vn'`, `ludy.vn`):** Remains the default for existing organizations and Vietnam onboarding, with full Vietnam statutory accounting, e-invoicing, tax filings (VAT/GTGT, PIT/TNCN, CIT/TNDN, FCT, TT58/TT99/TT133), and Vietnam statutory HR/payroll (BHXH, PIT).
- **Global Mode (`localization_pack = 'global'`, `ludy.so` / `app.ludy.so` / `api.ludy.so`):** Delivers all operational apps (Vy, Messenger, Teamwork, CRM, Marketing, eSign, Analytics) plus Core Multi-Currency Finance and Core HR, while hiding Vietnam-only statutory tax and payroll filings until country-specific localization packs are built on customer demand.

## The gate

Every issue, plan and PR passes this gate. The PO checks it when writing or picking an issue. The coordinator checks it when accepting a PR. When fit is unclear, the issue says so and the owner decides; nobody builds on a guess.

### 1. Fit

The work shortens or secures a task that an owner, bookkeeper or salesperson of a small business does at least monthly.

Global OPC/SME staples belong in core scope, including multi-timezone scheduling, Microsoft 365/Outlook, CalDAV, multi-currency workflows, and global messaging channels.

A feature that mainly serves large organisations waits in the Icebox, even when its design is settled. Examples:

- several legal entities or branches with their own books, mail or tax filings, and consolidation;
- SSO, SCIM, territories, and custom objects at scale;
- approval chains with more steps than a small team needs, and non-calendar fiscal years;
- agency and many-client consoles, white label;
- scale and fairness work for very large installs;
- hardening for a case no small business has hit yet, unless the current milestone's checklist names it.

Applied on 2026-11-02: #2125, #2126, #2172, #1595 and #1710 moved to the Icebox, and #1374 and #1375 were cut to the Google slice (the 2026-12-30 global scope decision supersedes the Microsoft 365 and CalDAV deferral).

### 2. Smallest useful slice

- It works for one person with the defaults and no setup.
- A setting exists only where a real small business needs a choice.
- One screen and one flow beat a configurable framework. Example: W1 ads (#2295) is one campaign, one ad set and one ad, pre-filled from the post.

### 3. AI part named

A core feature's acceptance says:

- what the AI coworker reads, sorts, matches, drafts or proposes in that very screen;
- how review stays short: batch approval of clean groups, rules learned from corrections, limits the owner sets.

Every model call goes through the AI budget meter (#2382: `metered(...)` under `withAiScope`, with a key in `AI_FEATURES`). The core keeps working with AI off or out of budget. AI output stays tainted, and a person approves anything that posts money, sends a message or spends. Pure correctness fixes and plumbing need no AI part.

### 4. AI coworkers

AI is a coworker. Vy is the general manager across every app, and is both a coworker and an assistant (owner, 2026-11-10); the other coworkers are never called assistants. Each app has its own coworker, whose default name the org can change. The roster is in DESIGN.md section 1.1.

### 5. Proportionate security

Tenancy, the ledger's rules, approvals, authentication and data protection are never weakened. Security work beyond the current milestone's checklist waits, as "Picking up work" in AGENTS.md says.

### 6. Reference products

The owner decided on 2026-11-04 which products Ludy measures itself against, aligned with global positioning on 2026-12-30.

- **Global core parity references:** global SME leaders guide core product parity globally.
  - Odoo is closest in how Ludy is built: open source, one platform and one database, apps installed on top that declare what they depend on, self-hosted or cloud.
  - Xero and QuickBooks guide small-business multi-currency accounting; where they offer payroll, it sits inside the accounting app.
  - Slack, Lark, Linear, Notion, HubSpot and DocuSign guide core team messaging, workspace collaboration, projects/issues, docs, CRM and e-signature workflows.
- **Vietnamese localization and workflow references:** MISA AMIS and Base.vn serve as references for Vietnamese localization and workflow fit.
  - MISA AMIS covers Vietnamese SMEs and household businesses, TT133, e-invoices and tax filing, with apps grouped by area (AMIS Kế toán, AMIS Nhân sự, AMIS Tiền lương) under one account.
  - Base.vn is an all-in-one suite for Vietnamese businesses (people, work, sales) without accounting.
- **Secondary references: the large vendors.** SAP, Oracle, Workday and Microsoft Dynamics show how a full suite splits its areas.
- What the suites share: one sign-in, one people list and one database across apps. HR and payroll are an app of their own with their own roles, and post their totals to accounting.
- Ludy formalizes this split as a four-tier hierarchy across code and UI (`packages/kernel-contract/src/apps.ts`, [DESIGN.md](../../DESIGN.md) section 1.1, [#3796](https://github.com/DOS/Ludy/issues/3796)): **Suite** (Ludy) -> **App** (user-facing workspaces: Teamwork, Finance, Engage, HR, eSign, Ludy AI) -> **Feature Group** (sidebar groups inside an App) -> **Module** (independently deployed via `LUDY_MODULES` and toggled per org in Settings).

[ai-first-reference-study.md](../research/ai-first-reference-study.md) compares what these products do with AI.
