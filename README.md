<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/ludy-wordmark-dark.svg">
    <img src="docs/assets/readme/ludy-wordmark-light.svg" alt="Ludy" height="56">
  </picture>
</h1>

<p align="center">
  <b>The open-source, all-in-one Business OS with a built-in AI team for solo founders and SMEs.</b><br>
  Nine integrated apps across 13 modules on one kernel. AI coworkers prepare the work. You approve.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/DOS/Ludy/releases"><img src="https://img.shields.io/github/v/release/DOS/Ludy?include_prereleases&label=Release" alt="Latest Release"></a>
  <a href="https://github.com/DOS/Ludy/actions/workflows/ci.yml"><img src="https://github.com/DOS/Ludy/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="#30-second-quick-start"><img src="https://img.shields.io/badge/Self--Host-docker%20compose-2496ED?logo=docker&logoColor=white" alt="Self-Host with Docker Compose"></a>
  <a href="#connect-claude-and-chatgpt-via-mcp"><img src="https://img.shields.io/badge/MCP-179%20tools-7C3AED" alt="MCP Ready: 179 tools"></a>
  <a href="https://ludy.so"><img src="https://img.shields.io/badge/Website-ludy.so-10B981" alt="Website: ludy.so"></a>
</p>

<p align="center">
  <a href="#30-second-quick-start">Quick Start</a> ·
  <a href="#the-9-app-suite">9-App Suite</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#connect-claude-and-chatgpt-via-mcp">MCP</a> ·
  <a href="#in-numbers">In Numbers</a> ·
  <a href="docs/self-host/README.md">Self-Host</a> ·
  <a href="#development">Development</a> ·
  <a href="https://github.com/DOS/Ludy/discussions">Community</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/team-dark.svg">
    <img src="docs/assets/readme/team-light.svg" alt="You approve. Vy, the general manager, coordinates three AI coworkers: Ly for Finance and HR, Dy for CRM and sales, Uy for Marketing. The AI proposes, you decide." width="880">
  </picture>
</p>

## The 9-App Suite

Ludy replaces fragmented SaaS tools with nine integrated apps across 13 switchable modules sharing one kernel, one database, one command runtime, and one AI coworker team: **Vy** (general manager, coworker and assistant) coordinates **Ly** (Finance & HR), **Dy** (CRM), and **Uy** (Marketing). Every model call runs through the AI budget meter, core workflows run with AI turned off, and a person always approves money, messages, and spend.

| App | Modules | What it does | AI Coworker |
|---|---|---|---|
| **Teamwork** | `projects`, `notes`, `meetings`, `mail` | Project and task boards, linked notes, meeting recordings, transcripts, AI minutes, and shared/private webmail | **Vy** |
| **Finance** | `finance` | TT133 double-entry ledger, Vietnamese e-invoice XML/PDF/photo parsing, bank matching, VAT and B01/B02 tax reports, Excel and MISA exports | **Ly** |
| **CRM** | `crm` | Unified customer inbox, contacts and companies, deal pipeline, quotes, sales orders, and public booking pages | **Dy** |
| **Marketing** | `social`, `ads`, `email` | Social publishing and client review links, ad spend and attribution tracking, email campaigns and dynamic segments | **Uy** |
| **HR** | `hr` | Employee records, contracts, leave and timekeeping, payroll runs, declarations, and self-service hub | **Ly** |
| **eSign** | `sign` | PDF and `.docx` signing envelopes, reusable templates, Zalo/email/QR signing links, and offline verification | **Vy** |
| **Messenger** | `messenger` | Team channels, direct messages, record-linked threads, inline approval cards, and in-channel `@Vy` dispatch | **Vy** |
| **Analytics** | `analytics` | Cross-app KPIs across Finance, CRM, Marketing, external data sources, and CSV metric series | **Vy** |
| **AI** | `packages/agent`, `/mcp` | Built-in AI Inbox, coworker team (Vy, Ly, Dy, Uy), AI budget metering, AI-off fallback, and 179 scoped MCP tools for Claude & ChatGPT | **Vy, Ly, Dy, Uy** |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/features-dark.svg">
    <img src="docs/assets/readme/features-light.svg" alt="The 9-app Ludy suite: Teamwork, Finance, CRM, Marketing, HR and Payroll, eSign, Messenger, Analytics, AI Coworkers, MCP Ready, private by design, yours to run." width="880">
  </picture>
</p>

## How It Works

Forward or upload a purchase invoice (Vietnamese e-invoice XML parsed deterministically, or PDFs and photos read with any OpenAI-compatible model). Deterministic rules check line totals, VAT, tax-code check digits, and duplicates before putting a proposed TT133 journal entry in your AI Inbox. You review, adjust if needed, and approve to post balanced entries ready for Excel export.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/flow-dark.svg">
    <img src="docs/assets/readme/flow-light.svg" alt="Five steps: drop the invoice in, the AI reads it, fixed rules check every number, you approve, the books are done." width="880">
  </picture>
</p>

### Three Architectural Guarantees

Enforced across the codebase and verified by automated invariant suites on every merge:

1. **AI proposes, humans approve.** Model output is treated as untrusted data and checked by deterministic rules. Money, customer messages, and ad spend are never approved by an AI (four-eyes approval and MFA step-up guard sensitive actions). Every model call goes through the AI budget meter, and core workflows work with AI disabled.
2. **One write path.** Every state change is an idempotent command executed through `Runtime.execute()`, ensuring authorization, validation, and an append-only tamper-evident audit log on every write.
3. **AGPL open source & row-level tenancy.** Zero proprietary lock-in, single-command `docker compose up` self-hosting, and PostgreSQL row-level security (`org_id`) isolating every organization at the database layer.

<details>
<summary>System architecture diagram</summary>

```mermaid
flowchart LR
  subgraph You
    B["Browser app<br/>(Vietnamese and English)"]
    A["AI apps<br/>(Claude, ChatGPT)"]
  end
  subgraph Ludy["Your Ludy (one docker compose)"]
    API["api<br/>web app, /api, /mcp"]
    W["worker<br/>outbox, jobs, archive"]
    R["one runtime<br/>every change is a command"]
    X["ludy-extract<br/>parses files in a sandbox"]
    M["ludy-media<br/>measures recordings"]
    PG[("PostgreSQL<br/>row-level isolation<br/>append-only audit log")]
    F[("Files<br/>disk or S3")]
    AU["Supabase Auth<br/>sign-in and two-factor"]
  end
  AI["Any OpenAI-compatible model<br/>(you choose, can be off)"]
  B --> API
  A -- "scoped OAuth, you allow it" --> API
  API --> R --> PG
  W --> R
  W --> X
  API --> M
  API --> AU
  API --> F
  W --> F
  W -. "proposals only" .-> AI
```

</details>

## 30-Second Quick Start

Requires Docker with Compose. No cloud account or external service needed.

```bash
git clone https://github.com/DOS/Ludy.git
cd Ludy
docker compose up
```

1. Open [http://localhost:8080](http://localhost:8080), create an account and organization, and drop an e-invoice XML into the Inbox.
2. Bundled auth emails (confirmation, password reset) and member invites are captured locally by Mailpit at [http://localhost:8025](http://localhost:8025).
3. Moving to a public server? Copy [`.env.example`](./.env.example) to `.env`, replace every sample secret, and follow the [Self-Hosting Guide](docs/self-host/README.md) (TLS, SMTP, S3/R2 storage, sign-up policies, backups, upgrades) plus the [Pilot Readiness Preflight](docs/runbooks/pilot-readiness.md) (`pnpm pilot:check -- --url https://ludy.example.com`).

## Connect Claude and ChatGPT via MCP

Ludy ships a built-in remote **Model Context Protocol (MCP)** server at `PUBLIC_URL/mcp` over Streamable HTTP with OAuth 2.1 dynamic client registration.

- **179 scoped tools** (100 read-only, 79 scoped draft/proposal/write) covering Finance, CRM, Marketing, Teamwork, HR, and cross-app signals.
- **Owner-controlled consent**: only an organization owner or admin can authorize a connection, disconnect it immediately in Settings, and inspect every tool call in the audit log.
- **Built-in guardrails**: daily row limits, expiring grants, Stop-AI kill switch, and zero autonomous approvals, publishing, or spending.

See the step-by-step [Claude & ChatGPT Connection Guide](docs/runbooks/mcp-connect-claude-chatgpt.md) and the [MCP Endpoint Runbook](docs/runbooks/mcp-endpoint.md).

## In Numbers

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/numbers-dark.svg">
    <img src="docs/assets/readme/numbers-light.svg" alt="Ludy in numbers, counted from the repository: modules, commands and queries, migrations, test cases, invariant suites, decisions, languages, AI coworkers, MCP tools, lines of TypeScript." width="880">
  </picture>
</p>

<details>
<summary>How these numbers are counted</summary>

Every number is computed directly from the repository by `node tools/readme-assets.mjs` (run `node tools/readme-assets.mjs --check` to verify the committed SVGs and `apps/web/src/content/stats.ts` match the repository). Counted on 2026-12-28:

| Number | How it is counted |
|---|---|
| 13 modules | Directories under `modules/` (`ads`, `analytics`, `crm`, `email`, `finance`, `hr`, `mail`, `meetings`, `messenger`, `notes`, `projects`, `sign`, `social`), on top of the always-on `kernel`. |
| 4,498 commands + queries | Registered kernel and module runtime operations: 2,603 commands and 1,895 queries. |
| 1,831 database migrations | Tracked forward-only `supabase/migrations/*.sql` files. |
| 50,000+ test cases | Lines opening an `it(` or `test(` case in tracked `*.test.ts(x)` files (50,769; table-driven `it.each` counts once). |
| 652 invariant test suites | Files under `test/invariant/` plus pgTAP gate files `supabase/tests/database/_*.test.sql` ([what they guard](docs/security/invariant-suite.md)). |
| 54 design decisions | Tracked Architecture Decision Records in `docs/adr/NNNN-*.md` (excluding `.vi.md` translations). |
| 2 app languages | Message bundles in `apps/app/src/i18n/messages/` (Vietnamese and English). |
| 4 AI coworkers | Shipped coworkers on the active roster (`Vy`, `Ly`, `Dy`, `Uy`). |
| 179 MCP tools | Unique `ludy_*` tools in the snapshot-tested catalog `apps/kernel/test/fixtures/mcp-tool-catalog.json` (100 read-only, 79 scoped draft/proposal/write; 80 in `company_read`). |
| 6,210k+ lines of TypeScript | `git ls-files '*.ts' '*.tsx' \| xargs cat \| wc -l` (6,215,386), tests and generated code included. |

</details>

## Development

Requires **Node 26** and **pnpm** (pinned version downloaded automatically).

```bash
pnpm install
docker compose up -d db auth auth-grants mailpit   # or point .env at PostgreSQL 17
pnpm db:migrate
pnpm dev                                           # kernel on :8080, web app on :5173
pnpm test                                          # unit tests
```

<details>
<summary>Repository layout</summary>

```text
apps/kernel               API, worker, prober, usage report, and migrations runner
apps/app                  Web application (Vite + React + TanStack Router), served by the kernel
apps/web                  Marketing site (Next.js)
apps/extract              ludy-extract: isolated file parsing sandbox (no secrets, no egress)
apps/media                ludy-media: recording inspection wrapper
packages/db               PostgreSQL pool, Kysely types, migration runner
packages/kernel-*         Contract (zod + oRPC), runtime (single write path), kernel module
packages/extract-contract Limits, schemas, and worker client for ludy-extract
packages/l10n-vn          Vietnamese invoice checks, tax codes, and TT133 accounting rules
packages/agent            AI extraction and coworker calls (only package talking to a model)
modules/finance           Accounting, AI Inbox, invoices, vouchers, bank matching, tax & reports
modules/crm               Unified inbox, contacts, companies, deals, quotes, orders, bookings
modules/social            Social post composer, review links, scheduling, and publishing
modules/ads               Ad spend tracking, attribution, and campaign drafts
modules/email             Email marketing campaigns, templates, audiences, and segments
modules/hr                HR & payroll: employees, contracts, leave, runs, and declarations
modules/sign              eSign PDF/.docx envelopes, templates, QR/link signing, offline verify
modules/projects          Teamwork project and task boards
modules/meetings          Teamwork recordings, transcripts, and AI meeting minutes
modules/notes             Teamwork personal and shared notes linked to business records
modules/mail              Teamwork private and shared webmail accounts, RBAC members, sealed credentials
modules/messenger         Team channels, DMs, record-linked threads, approval cards, and @Vy triggers
modules/analytics         Cross-app business analytics, daily rollups, external sources, and CSV metrics
supabase/migrations       Forward-only SQL migrations (the only place for schema changes)
```

</details>

<details>
<summary>Operations, configuration, monitoring & AI evals</summary>

- **Configuration & Self-Hosting:** Full environment reference in [`.env.example`](./.env.example) and deployment guide in [`docs/self-host/README.md`](docs/self-host/README.md) (modules, AI endpoint, branding, inbound email, Turnstile, S3/R2 storage, SSE realtime, Supabase Auth, MFA step-up).
- **Pilot Readiness Preflight:** Run `pnpm pilot:check -- --url https://ludy.example.com` before onboarding real users; full checklist in [`docs/runbooks/pilot-readiness.md`](docs/runbooks/pilot-readiness.md).
- **Monitoring, Alerts & Weekly Usage Reports:** Built-in `prober` role (Slack, Discord, Telegram, generic webhooks, status page) and `usage-report` CLI (`docker compose --profile prober up -d`, `pnpm alert:test`, `pnpm usage:report`). See [`docs/runbooks/alerts.md`](docs/runbooks/alerts.md) and [`docs/runbooks/incidents.md`](docs/runbooks/incidents.md).
- **AI Endpoint Conformance & Evals:** Verify any OpenAI-compatible model before production with `pnpm ai:conformance`, `pnpm ai:eval`, and `pnpm ai:eval:documents` ([`docs/runbooks/ai-eval.md`](docs/runbooks/ai-eval.md)).
- **Architecture & Design System:** [`docs/plan/crove-os-kernel.md`](docs/plan/crove-os-kernel.md), [`DESIGN.md`](DESIGN.md), and [`docs/contributing.md`](docs/contributing.md).

</details>

## Community, Contributing & License

- **Discussions & Support:** [GitHub Discussions](https://github.com/DOS/Ludy/discussions)
- **Issues & Roadmap:** [GitHub Issues](https://github.com/DOS/Ludy/issues) · [Milestones](https://github.com/DOS/Ludy/milestones)
- **Contributing:** Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`docs/contributing.md`](docs/contributing.md)
- **Security:** Report vulnerabilities via [`SECURITY.md`](./SECURITY.md)
- **About the name:** Ludy was called Crove until October 2026; internal identifiers completed migration in [#1682](https://github.com/DOS/Ludy/issues/1682) ([ADR-0054](./docs/adr/0054-rebrand-internal-crove-identifiers-to-ludy.md)).
- **License:** AGPL-3.0-only. See [`LICENSE`](./LICENSE), [`TRADEMARKS.md`](./TRADEMARKS.md), and [`CLA.md`](./CLA.md). © Ludy / DOS.
