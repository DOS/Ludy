# Analytics V1 (Toggleable Analytics App & AI Data Analyst Coworker): Design Specification

> **Status: Proposed (Pending Owner Ratification of `D-1` to `D-4`).** Date: 2026-12-14. Issue: [#8804](https://github.com/DOS/Ludy/issues/8804). Line: `line:platform`, `priority:P1`.
>
> Builds on [ADR-0018](../adr/0018-untrusted-content.md) (untrusted content), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md) (OSS core and self-hostable `docker compose up`), [ADR-0031](../adr/0031-module-enablement.md) (module enablement), [ADR-0040](../adr/0040-ads-read-only-sources.md) (read-only external source connectors and credential sealing), [ADR-0053](../adr/0053-per-org-app-enablement.md) (per-org app enablement), [DESIGN.md](../../DESIGN.md) (Section 1.1: Vy-only conversational model and AI coworker roster), and [scope.md](../product/scope.md) (OPC/SME AI-first gate). Vietnamese owner summary: [analytics-v1.vi.md](analytics-v1.vi.md).

---

## 1. Goal, OPC/SME Fit, and V1 Non-Goals

### 1.1 Product goal

One-person companies (OPCs) and small and medium businesses (SMEs) in Vietnam, including 3 to 20-person SaaS startups, mobile app teams, e-commerce shops, and indie game studios, review business and product performance every week and month. They do not have a dedicated Data Analyst or Data Ops engineer. Today, founders jump between five disconnected tabs (bank statements, accounting software, Meta/Google/TikTok Ads, GA4, App Store Connect, or a BigQuery console) and paste numbers into brittle spreadsheets to answer basic questions like *"What is our real ROAS and LTV/CAC this month?"* or *"Why did paid signups drop last week?"*

**Analytics V1** delivers a lightweight, **per-org toggleable** Analytics app (`analytics`, OFF by default for solo/traditional service orgs, one-click enable in Settings -> Apps & Modules per `ADR-0053`) built on a **2-Layer Hybrid Data Architecture** plus a lightweight fallback:

1. **Zero-setup Cross-App Business Analytics (Ludy Internal):** Instant executive KPIs (real cash/ledger revenue, gross margin, ad spend, ROAS, CAC, LTV, deal conversion funnel, AR/AP aging) by joining Ludy's own **Finance**, **Marketing**, and **CRM** tables on the shared `org_id` and `party` model. Works on day one with zero external setup.
2. **Layer 1 - Daily Summary Rollups (Scheduled Pull):** Scheduled pull of daily (or optional hourly) aggregated metrics from external platform APIs (**GA4**, **AppsFlyer**, **Unity Analytics**, **Meta / Google / TikTok Ads**, **App Store Connect / Google Play Console**) into compact, tenant-scoped Ludy PostgreSQL rollup tables. **Never ingests raw event or clickstream logs** from external platforms into Ludy's transactional accounting database.
3. **Layer 2 - Read-Only Live Query Push-Down (Existing Warehouse):** For SMEs and app/game studios that already keep raw telemetry in **BigQuery** or an external **PostgreSQL / ClickHouse** warehouse, Analytics V1 runs strict read-only live queries directly against their warehouse with `SELECT`-only validation, `statement_timeout`, sealed credentials, and a hard scan-byte cap (such as BigQuery `maximumBytesBilled`). Zero raw warehouse tables are copied into Ludy.
4. **Lightweight Fallback (Summary Webhook Ingest + CSV Upload):** For small SaaS/web teams or shops without external analytics APIs or a warehouse: a simple authenticated webhook/SDK endpoint for light product events or pre-aggregated summaries (rolled up daily for DAU/MAU, signup-to-paid funnels, and D1/D7/D30 retention with a strict 90-day raw-buffer cap) plus one-click CSV/spreadsheet upload.
5. **AI Data Analyst Coworker (Coordinated via Vy):** Following the Vy-only conversational model ([DESIGN.md](../../DESIGN.md) Section 1.1, owner decision 2026-12-12), users ask **Vy** in plain Vietnamese; Vy delegates to the Analytics coworker to run deterministic parameterized read-only queries, render safe charts, and surface daily/weekly anomaly alerts inside Analytics screens.

### 1.2 OPC/SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How Analytics V1 passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Weekly and monthly revenue, ROAS, CAC/LTV, retention, and funnel reviews are core recurring tasks for SMEs, SaaS teams, e-commerce shops, and indie studios. |
| **2. Smallest useful slice** | One person can use it with defaults and no setup | Turning on `analytics` immediately populates the Executive Overview from Ludy Finance, CRM, and Marketing with zero configuration. Adding GA4, BigQuery, or a CSV takes one connection form; progressive disclosure keeps the sidebar to 4 plain items (`Overview`, `Funnels & Retention`, `Sources`, `Saved Views`). |
| **3. AI part named** | Named coworker action per screen, metered via `AI_FEATURES`, 100% AI-off parity | Users ask **Vy** in plain Vietnamese; Vy dispatches to the Analytics coworker (proposed default **Ky**, see `D-1`) for deterministic parameterized queries, chart generation, and anomaly summaries. Every model call runs through `metered(...)` under `withAiScope` (`'analytics'`). With AI off or budget spent, all dashboards, connectors, rollups, CSV uploads, and saved queries work 100%. |
| **4. Human approval** | Person approves money, messages, spend, and config | Analytics V1 is strictly read-only toward business data and external warehouses. AI output is tainted (`ADR-0018`): it can never execute arbitrary DDL/DML, modify credentials, or change scan-byte budgets. Owners/admins configure connectors and caps explicitly. |
| **5. Proportionate security & self-hosting** | Tenancy, RLS, credential sealing, AGPL `docker compose up` | Strict `org_id` + `PRIMARY KEY (org_id, id)` + `ludy_kernel.apply_tenant_rls`, money as `NUMERIC`/decimal string, sealed warehouse credentials, SSRF guards, scan-byte caps, and zero DOS-only dependencies (`ADR-0027`). |

### 1.3 Explicit V1 non-goals (Deferred to V2 / Icebox)

To keep V1 lean, fast on `docker compose up`, and free of Enterprise Data Ops complexity, the following are explicitly out of scope for V1:

- **High-volume raw clickstream / game telemetry ingestion** (millions of raw events/day needing dedicated ClickHouse, DuckDB, or R2 Iceberg storage -> deferred to V2).
- **Enterprise Data Ops navigation and tooling:** No `"Data Model"` editors, `"Event Management"` schema registries, dbt DAG orchestrators, or semantic-layer IDEs cluttering the sidebar.
- **Multi-entity corporate consolidation** across separate legal entities or white-label agency BI consoles.
- **Write-back or mutation SQL** against external data warehouses (strictly read-only `SELECT` push-down).
- **Separate coworker chat drawers** or `"Ask <coworker>"` chat buttons (Vy is the single conversational interface across all Ludy apps).

---

## 2. 2-Layer Hybrid Data Architecture & User Flow

### 2.1 Clean progressive-disclosure navigation (zero Data Ops jargon)

When an org enables `analytics` in Settings -> Apps & Modules, the sidebar exposes only four plain, job-named screens:

1. **Overview (`Tổng quan`):** Cross-app business KPIs (Real Cash & Ledger Revenue from Finance, Ad Spend from Marketing, Pipeline & Won Deals from CRM, blended ROAS, CAC, LTV) plus active anomaly cards attributed to the Analytics coworker.
2. **Product & Funnels (`Sản phẩm & Phễu`):** DAU/MAU, signup-to-paid conversion funnels, and D1/D7/D30 cohort retention sourced from Layer 1 rollups, Layer 2 warehouse views, or light webhook/CSV uploads.
3. **Sources (`Nguồn dữ liệu`):** One-page connector hub showing Ludy Internal (always on, zero setup), Layer 1 API connectors (sync status, last refresh, manual refresh button), Layer 2 read-only warehouse connections (test connection, scan-byte cap, daily usage), and CSV / Summary Webhook setup.
4. **Saved Views (`Báo cáo đã lưu`):** Reusable read-only charts, parameterized metric views, and scheduled daily/weekly anomaly digests.

### 2.2 Layer 1: Daily Summary Rollups (Scheduled Pull)

- **Design principle:** Pull only **aggregated metrics** (daily grain by default, optional hourly per source per `D-4`) into tenant-scoped PostgreSQL tables. Never pull or store raw user clickstreams or per-event telemetry from external platforms.
- **Supported sources (phased per `D-2`):**
  - **Ludy Internal (always-on baseline):** Materialized/scheduled daily rollups joining `ludy_finance` (ledger revenue, bank inflows, payroll, AR/AP), `ludy_crm` (`party`, deals won/lost, stage transitions), and `ludy_ads` / `ludy_email` / `ludy_social` (ad spend, clicks, conversions, campaign engagement).
  - **External Platform APIs:** Google Analytics 4 (GA4 Data API), Meta / Google / TikTok Ads (reusing existing `ADR-0040` read-only ad sources where connected), AppsFlyer (Aggregate Pull API), Unity Analytics (Reporting API), App Store Connect & Google Play Console (sales/installs/subscription summaries).
- **Execution & reliability:**
  - Pull jobs run asynchronously via `ludy_jobs` (pg-boss) outside request transactions, using `ludy_kernel.external_call` idempotency keys (`analytics:sync:<source_id>:<date_bucket>`).
  - Upserts into `ludy_analytics.metric_daily` are idempotent per `(org_id, source_id, metric_date, metric_key, dimension_hash)`.
  - Monetary metrics (`spend`, `revenue`, `arpu`, `cac`, `ltv`) are stored as `NUMERIC(20, 6)` alongside `currency_code` (default `'VND'`) and computed via `decimal.js` (`@ludy/l10n-vn` money helpers) in TypeScript.

### 2.3 Layer 2: Read-Only Live Query Push-Down

For 5-to-20-person SaaS, app, or game studios that already stream raw events into **BigQuery** or an external **PostgreSQL / ClickHouse** warehouse, copying raw tables into Ludy would duplicate storage and bloat self-hosted Postgres. Instead, Layer 2 pushes read-only analytical queries directly to the org's warehouse:

- **Strict `SELECT`-only validation:** Every query (whether authored by a member or parameterized by the Analytics coworker) passes a deterministic SQL validator before leaving Ludy:
  - Single statement only (rejects `;`-chained statements).
  - Allows only `SELECT` / `WITH ... SELECT` (rejects `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `GRANT`, `REVOKE`, `COPY`, `CALL`, `EXEC`, `SET`, `LOAD`, `EXPORT`).
  - Enforces a hard outer row cap (`LIMIT 1000` maximum) so large scans cannot exhaust kernel memory.
- **Cost & latency guardrails:**
  - **BigQuery:** Always sets `maximumBytesBilled` to the org's configured per-query cap (default **1 GiB/query**, `D-3`) and runs a dry-run byte estimate before execution when invoked by AI. Tracks cumulative daily bytes billed per org against the org's daily scan budget (default **10 GiB/day**, `D-3`).
  - **External PostgreSQL / ClickHouse:** Connects using a read-only database user (enforced via `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` on Postgres / `readonly = 1` on ClickHouse), hard `statement_timeout` (15 seconds), and SSRF protection blocking loopback, link-local, RFC1918 private, and cloud metadata IP ranges in production (with an explicit dev override for local `docker compose`).
- **Credential sealing:** Service-account JSON keys (BigQuery) and connection strings (Postgres/ClickHouse) are sealed at rest using Ludy's existing kernel credential envelope (`apps/kernel/src/credentials.ts`), decrypted only in memory inside the query worker, never returned in API responses, and never written to logs or audit payloads.
- **Short-lived result cache:** Query results are cached briefly (e.g., 5 to 15 minutes, scoped strictly by `org_id` + `connection_id` + query hash) to prevent repeated warehouse scans when a founder reloads a dashboard.

### 2.4 Lightweight Fallback: Summary Webhook Ingest & CSV Upload

For small businesses that have neither external analytics APIs nor a data warehouse:

- **Summary / Light Product Event Webhook (`POST /api/v1/analytics/ingest`):**
  - Authenticated with a revocable, org-scoped ingest token (hashed at rest with SHA-256; never exposes `org_id` as an unauthenticated parameter).
  - Accepts either **pre-aggregated daily summaries** (written directly to `ludy_analytics.metric_daily`) or **light product events** (e.g., `signup`, `activate`, `purchase`, `session_start`, capped at SME scale such as 50,000 events/day per org in V1).
  - Light events land in a bounded buffer table (`ludy_analytics.light_event_buffer`), are rolled up nightly into `ludy_analytics.metric_daily` and `ludy_analytics.cohort_retention_daily` (DAU/MAU, funnels, D1/D7/D30 retention), and **raw buffer rows older than 90 days are pruned automatically** to protect Postgres disk and vacuum performance.
- **CSV / Spreadsheet Upload:**
  - Owners upload a CSV (e.g., exported from Shopee, TikTok Shop, POS, or a manual sheet), map columns (`date`, `metric`, `amount`/`value`, `currency`, optional `channel`/`campaign`), preview validation errors, and import into `ludy_analytics.metric_daily` via `Runtime.execute()`.

---

## 3. AI Data Analyst Coworker (Coordinated via Vy)

Per [DESIGN.md](../../DESIGN.md) Section 1.1 and the 2026-12-12 owner decision (#8433):

- **Vy is the ONLY conversational interface:** Users never open a separate Analytics chat drawer or click `"Hỏi Ky"`. They ask **Vy** in plain Vietnamese (for example: *"Tháng này ROAS kênh nào tốt nhất và vì sao doanh thu thực thu tuần qua giảm?"* or *"So sánh tỷ lệ giữ chân D7 của nhóm đăng ký tháng 11 và tháng 12"*).
- **Vy delegates to the Analytics coworker (`analytics` roster key, proposed name `Ky` in `D-1`):**
  1. **Deterministic parameterized metric queries (`analytics.coworker.query_metrics`):** Translates the user's question into a validated query against an allowlisted metric catalog (Layer 1 rollups + Ludy Internal) or a validated `SELECT`-only parameterized template on Layer 2 (with dry-run byte check before execution). Returns exact `decimal.js`-formatted figures and a read-only chart spec.
  2. **Daily / weekly anomaly & trend summaries (`analytics.coworker.detect_anomalies`):** Runs deterministic statistical checks (rolling 7-day / 28-day z-score and period-over-period delta thresholds) on `metric_daily`, then uses the LLM strictly to write a concise Vietnamese plain-language explanation of what moved and which channel/dimension drove it. Displayed on Overview with `<CoworkerAttribution>`.
  3. **Executive brief cards (`analytics.coworker.summarize_period`):** Produces a short weekly/monthly Vietnamese owner digest linking real Finance cash/revenue with Marketing spend and product retention.

### Guardrails & AI-off parity

- **AI budget meter:** Every LLM call runs through `metered(...)` under `withAiScope` with registered feature key `'analytics'` in `AI_FEATURES`.
- **Tainted output (`ADR-0018`):** AI never runs arbitrary unvalidated SQL, never executes DDL/DML, and never modifies Finance, CRM, Marketing, or connector settings. Deterministic validators enforce `SELECT`-only, `org_id` scoping, row limits, and byte caps before any query runs.
- **100% AI-off parity:** When AI is turned off for the org or the monthly AI budget is exhausted, all Overview KPIs, Funnels & Retention charts, Layer 1 rollups, Layer 2 saved read-only queries, CSV uploads, and webhook rollups continue working 100% without degradation.

---

## 4. Tenancy, Security, Schema Sketch & Self-Hosting

### 4.1 Invariants & AGPL self-hosting

- **One write path:** Every state mutation (connector config, saved views, rollup upserts, CSV imports, anomaly records, ingest token rotation) runs through `Runtime.execute()` (`packages/kernel-runtime`). Network I/O (API pulls and live warehouse queries) runs strictly outside DB transactions.
- **Tenancy & RLS:** Every table in `ludy_analytics` carries:
  - `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`
  - `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`
  - `PRIMARY KEY (org_id, id)`
  - Composite foreign keys led by `org_id` with supporting btree indexes
  - RLS applied via `ludy_kernel.apply_tenant_rls(...)`
  - Every SQL helper function sets `search_path = pg_catalog, pg_temp`.
- **Money:** Stored as `NUMERIC(20, 6)` + `currency_code text` in SQL, serialized as decimal strings in contracts/API, arithmetic strictly via `decimal.js` (`@ludy/l10n-vn`).
- **AGPL & `docker compose up`:** Runs completely on the standard Ludy PostgreSQL + Node kernel stack with zero DOS-only services (`ADR-0027`).

### 4.2 Data-model sketch (`ludy_analytics`)

| Table | Primary Key | Role in V1 |
| --- | --- | --- |
| `ludy_analytics.data_source` | `(org_id, id)` | Configured sources (`kind`: `ludy_internal`, `ga4`, `appsflyer`, `unity_analytics`, `ads`, `app_store`, `google_play`, `bigquery`, `postgres`, `clickhouse`, `webhook`, `csv`), `layer` (`rollup` / `live_query` / `fallback`), `status`, `refresh_cadence` (`daily` / `hourly`), `credential_id` (sealed envelope ref), `last_synced_at`, `last_error`. |
| `ludy_analytics.metric_daily` | `(org_id, id)` | Layer 1 + fallback daily rollup store: `source_id`, `metric_date`, `metric_key`, `dimension_json`, `dimension_hash`, `value_numeric NUMERIC(20, 6)`, `currency_code`, `sample_count`, `updated_at`. Unique index on `(org_id, source_id, metric_date, metric_key, dimension_hash)`. |
| `ludy_analytics.cohort_retention_daily` | `(org_id, id)` | Pre-aggregated cohort retention (`source_id`, `cohort_date`, `day_offset` such as 1/7/30, `cohort_size`, `retained_count`) for instant D1/D7/D30 charts without scanning raw events. |
| `ludy_analytics.light_event_buffer` | `(org_id, id)` | Bounded 90-day buffer for lightweight webhook/SDK product events (`source_id`, `event_name`, `actor_hash`, `occurred_at`, `props_json`), rolled up nightly into `metric_daily` / `cohort_retention_daily` and pruned after 90 days. |
| `ludy_analytics.ingest_token` | `(org_id, id)` | Revocable org-scoped webhook ingest tokens (`token_hash`, `label`, `daily_event_cap`, `revoked_at`, `last_used_at`). |
| `ludy_analytics.saved_view` | `(org_id, id)` | Saved read-only charts and parameterized Layer 1 / Layer 2 queries (`name`, `source_id`, `query_spec_json`, `chart_type`, `created_by`). |
| `ludy_analytics.query_usage_daily` | `(org_id, id)` | Per-org daily Layer 2 live-query guard (`connection_id`, `usage_date`, `query_count`, `bytes_billed`, `max_bytes_per_query`, `max_bytes_per_day`). |
| `ludy_analytics.anomaly_alert` | `(org_id, id)` | Deterministic anomaly detections with optional AI coworker Vietnamese explanation (`metric_key`, `metric_date`, `baseline_numeric`, `actual_numeric`, `delta_pct`, `severity`, `ai_summary`, `acknowledged_at`). |

---

## 5. Open Decisions for Owner Ratification (`D-1` to `D-4`)

Before any implementation issue or code is written for Analytics V1, owner JOY decides `D-1` to `D-4` via the interactive approval popup:

| # | Decision | Options (Recommended First) | Impact |
| --- | --- | --- | --- |
| **D-1** | **App name & AI coworker name** | 1. **(Recommended)** App: **Analytics / Phân tích** (`analytics`), coworker: **Ky** (matches the 2-letter `-y` roster convention alongside Vy, Ly, Dy, Uy; orgs can rename).<br>2. App: **Data / Dữ liệu**, coworker: **Ky** (or **Ny**).<br>3. App: **Analytics / Phân tích**, no separate coworker (Vy handles Analytics directly). | Locks the App switcher label, `MODULE_CATALOG` / `APP_IDS` naming, and `coworkers.ts` roster entry. |
| **D-2** | **Wave 1 connector priority** | 1. **(Recommended)** **Wave 1:** Ludy Internal (Finance + CRM + Marketing) + **GA4** + **BigQuery** (read-only live query) + **CSV / Summary Webhook**; **Wave 2:** AppsFlyer, Unity Analytics, App Store Connect / Google Play Console, external Postgres / ClickHouse.<br>2. **Broad Wave 1:** Include **AppsFlyer** and **Unity Analytics** in Wave 1 alongside Ludy Internal, GA4, BigQuery, and CSV/Webhook.<br>3. **Internal-first Wave 1:** Ludy Internal + CSV/Webhook only in Wave 1; defer GA4 and BigQuery to Wave 2. | Sets the Wave 1 delivery scope and time-to-first-shippable release. |
| **D-3** | **BigQuery live-query scan-byte default cap & daily budget** | 1. **(Recommended)** **1 GiB / query** default `maximumBytesBilled` + **10 GiB / day** per-org cap (configurable per org by owner/admin).<br>2. **500 MiB / query** default + **5 GiB / day** per-org cap (stricter cost protection).<br>3. **5 GiB / query** default + **50 GiB / day** per-org cap (looser for larger existing warehouses, higher BigQuery bill risk). | Protects SMEs from accidental BigQuery billing spikes when running live or Vy-delegated queries. |
| **D-4** | **Daily Summary Rollup refresh cadence & retention window** | 1. **(Recommended)** **Daily scheduled refresh** (default) + **manual refresh** button + optional **hourly** toggle per source; **24-month** rollup retention default (90-day cap on light webhook raw buffer).<br>2. **Daily only** + manual refresh; **12-month** rollup retention (smallest DB footprint, no multi-year YoY).<br>3. **Hourly default** for all connectors; **36-month** rollup retention (higher API quota and Postgres storage). | Balances freshness, year-over-year comparison, external API quotas, and self-hosted Postgres size. |
