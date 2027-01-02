# 3-Tier Agentic QA System (GCP Vertex AI / Gemini)

Status: Slice 1 (Tier 2 Vision UX Critic CLI) and Slice 2 (Tier 3 Gemini Computer Use Exploratory QA Runner + Midscene YAML export) implemented under `tools/qa-agent/` (issue [#14474](https://github.com/DOS/Ludy/issues/14474)). Companion Tier 1 deterministic sweep tracked in [#14473](https://github.com/DOS/Ludy/issues/14473).

This plan defines Ludy's three-tier automated QA architecture for catching layout, visual UX, dark mode, accessibility, and multi-step workflow regressions across Web, Mobile, and Desktop by pairing deterministic browser checks with GCP Vertex AI / Gemini multimodal vision and agentic testing.

## Why Three Tiers

No single testing tool fits every cadence and budget:

- Running an LLM on every pull request adds latency, flake, and spend for checks a deterministic DOM script catches in seconds with zero tokens.
- Conversely, deterministic DOM assertions cannot judge visual balance, awkward Vietnamese word wrapping, inconsistent cross-app styling, or dark-mode glare.
- Static screenshot critics catch visual issues on reachable screens, while multi-step exploratory flows need an autonomous visual agent to uncover state-dependent bugs before releases.

Splitting QA into three tiers keeps PR feedback fast and free while putting Gemini credits where multimodal reasoning adds the highest leverage.

```mermaid
flowchart TD
    A["Pull Request"] --> T1["Tier 1: Deterministic Playwright Sweep (0 tokens)"]
    T1 -->|"Overflow, nested scrollbars, console/HTTP errors"| G1["PR CI Gate"]
    B["On-demand / Pre-release / Staging"] --> T2["Tier 2: tools/qa-agent/ Gemini Vision UX Critic"]
    T2 -->|"Screenshots + DOM telemetry"| V["Vertex AI Gemini (env vars / ADC)"]
    V -->|"Strict zod validation + HTML escaping"| R["Standalone HTML + JSON + optional issue payloads"]
    C["Nightly / Pre-release Release Cut"] --> T3["Tier 3: Midscene.js + Gemini Computer Use (Slice 2)"]
    T3 -->|"Multi-step exploratory flows"| M["Web, Mobile, Electron Desktop"]
    T3 --> S["Stagehand self-healing regression specs"]
```

## Tier Comparison

| Tier | Tool / Location | Cadence | Token Cost | What It Catches | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | Deterministic Playwright layout invariant sweep (`e2e/tests/layout-invariants-sweep.spec.ts`, [#14473](https://github.com/DOS/Ludy/issues/14473)) | Every PR | 0 tokens | Horizontal overflow, nested vertical scrollbars, clipped header buttons, console/page errors, failed HTTP requests, broken images | Companion issue |
| **Tier 2** | `tools/qa-agent/` Gemini Vision UX Critic CLI ([cli.ts](../../tools/qa-agent/cli.ts)) | Staging / pre-release / on-demand (offline `--dry-run` in CI) | Bounded (`--max-calls`, default 18) | Double vertical scrollbars, unnecessary desktop sidebar collapse buttons outside Chat, prose bloat where `(i)` InfoPopover belongs, alignment drift, dark-mode contrast/balance issues, cross-app style drift, broken Vietnamese word wrapping | **Slice 1 (merged)** |
| **Tier 3** | `tools/qa-agent/` Gemini Computer Use Exploratory Runner ([explorer.ts](../../tools/qa-agent/explorer.ts), [scenarios.ts](../../tools/qa-agent/scenarios.ts)) + Midscene.js YAML export | Nightly / pre-release / on-demand (offline `--dry-run` in CI) | Bounded (`--max-steps`, `--max-calls`) | Multi-step SME journeys (workspace shell & Calendar navigation, Finance invoices & approval queue, CRM pipeline & deal detail) with hard origin/org-slug lock, destructive trigger refusal, and per-step telemetry | **Slice 2 (Web runner built; WIF nightly & Mobile/Desktop next)** |

## Tier 2 Design (`tools/qa-agent/`, Slice 1)

Slice 1 adds zero npm dependencies and edits zero protected files (`package.json`, `pnpm-lock.yaml`, and CI workflows remain untouched). It runs on Node 22.18+/24+ (repository `engines.node` is `>=26`) using native `fetch()` and type stripping, resolves the workspace's existing `zod` package from `packages/kernel-contract`, and loads `@playwright/test` dynamically from `e2e/` only when running live captures (so `--dry-run` and unit tests run completely offline).

Modules:

- [rubric.ts](../../tools/qa-agent/rubric.ts): Ludy UX rubric grounded in [DESIGN.md](../../DESIGN.md) and owner UX standards, viewports (`1440x900`, `1180x800`, `375x812`), themes (`light`, `dark`), and default screen routes.
- [schema.ts](../../tools/qa-agent/schema.ts): strict `zod` schemas (`strictObject`) for DOM telemetry, captures, critic findings (`P0` to `P3`), and reports; JSON parsing with size caps; deduplication and deterministic sorting; deterministic telemetry-derived findings that run even when AI is disabled.
- [vertex-gemini.ts](../../tools/qa-agent/vertex-gemini.ts): REST client supporting Vertex AI (`aiplatform.googleapis.com` for `global` or `<location>-aiplatform.googleapis.com` for regional endpoints) with bearer auth from `GOOGLE_ACCESS_TOKEN`, optional Google AI Studio fallback via `x-goog-api-key` header (`GEMINI_API_KEY` or `GOOGLE_GENAI_API_KEY`), `--dry-run` mock mode, request timeouts, one retry on transient `429`/`503`, and secret redaction on errors.
- [report.ts](../../tools/qa-agent/report.ts): standalone XSS-escaped HTML report (with restrictive CSP meta tag `default-src 'none'; img-src data:; style-src 'unsafe-inline';` and base64 validation for embedded PNGs), JSON report formatter, and optional GitHub issue payload builder (never posts unless `--create-issues` is explicitly passed).
- [cli.ts](../../tools/qa-agent/cli.ts): CLI orchestrator with `--base-url`, `--org-slug`, `--dry-run`, `--out-dir`, `--screens`, `--viewports`, `--themes`, `--model`, `--max-calls`, `--storage-state`, `--create-issues`, and `--repo`.

All AI responses are treated as tainted data:

1. Rendered DOM text and telemetry passed in prompts are explicitly wrapped as untrusted data to resist prompt injection.
2. Returned JSON is parsed inside a byte-size limit and validated with `zod` `strictObject` schemas (unknown keys, invalid severities, invalid categories, and oversized fields are rejected).
3. HTML report rendering escapes every string and validates embedded screenshot payloads before insertion.
4. GitHub issue payloads neutralize raw backticks/HTML and are written to `issues.json` without posting unless `--create-issues` is explicitly supplied.

## Tier 3 Exploratory Runner (`tools/qa-agent/`, Slice 2)

Slice 2 extends `tools/qa-agent/` with a zero-new-dependency bounded visual Computer Use exploratory runner and Midscene.js scenario export:

- [scenarios.ts](../../tools/qa-agent/scenarios.ts): Typed catalog of 3 core Ludy SME journeys (`shell-calendar-nav`, `finance-invoices-approvals`, `crm-pipeline-deal`) plus `exportScenarioAsMidsceneYaml` / `exportScenarioAsMidsceneJson` so the same journeys can run in Midscene.js.
- [explorer.ts](../../tools/qa-agent/explorer.ts): Bounded multi-step screenshot + interactive-element loop validating every AI action with strict `zod` (`strictObject` + discriminated union: `click`, `fill`, `press`, `scroll`, `navigate`, `assert`, `report_finding`, `done`), deterministic DOM telemetry at every step, and an offline `--dry-run` driver.
- [dom-helpers.ts](../../tools/qa-agent/dom-helpers.ts): Shared browser DOM telemetry, readiness check, interactive element snapshot (`data-ludy-qa-ref`), and URL redaction helpers.
- [report.ts](../../tools/qa-agent/report.ts): Adds `renderExplorerHtmlReport`, `formatExplorerJsonReport`, and `buildExplorerGitHubIssuePayloads` with full HTML escaping, CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline';`), and base64 screenshot sanitization.

Deterministic guardrails (never overridable by the LLM):

1. **Same-origin and org-slug prefix lock:** Rejects cross-origin URLs, protocol-relative URLs, non-HTTP(S) schemes (`javascript:`, `data:`, `file:`, `vbscript:`), path traversal (`..` / `%2e%2e`), auth/logout paths (`/login`, `/mfa`, `/logout`), and any path outside `/<orgSlug>/...`, enforced pre-action, via Playwright `context.route` pre-load navigation and hop-by-hop HTTP `3xx` redirect inspection (bounded to 5 hops via `maxRedirects: 0`) + popup closing, and post-action before observing (catching client-side redirects before any script or screenshot runs).
2. **Default-deny mutation, approval, and payment refusal with live DOM re-verification:** Allows only safe in-org links, read-only tabs/filters/search controls, and safe text inputs by default; blocks destructive, approval, ledger posting, e-invoice issuance, payment, sign-out, and unfamiliar mutation buttons (English and Vietnamese, NFC-normalized) unless `--allow-destructive` is explicitly passed on a disposable tenant. Re-verifies live DOM targets immediately before clicks, fills, coordinate hits (`elementFromPoint`, fail-closed), and `Enter`/`Space` key activations (`document.activeElement`), and stops after 3 consecutive blocked/invalid steps.
3. **Hard step and call budgets:** Enforces `--max-steps` (default `12`, hard max `30`) per scenario and `--max-calls` globally across all scenarios (counting transient retries).

### Tier 3 Exploratory CLI Usage

```bash
# Offline dry-run + Midscene YAML export (zero credentials, zero network)
node tools/qa-agent/cli.ts explore --dry-run \
  --scenario all \
  --export-midscene .qa-agent-out/midscene \
  --out-dir .qa-agent-out

# Live Vertex AI exploratory run against synthetic staging
node tools/qa-agent/cli.ts explore \
  --base-url https://beta-app.ludy.vn \
  --org-slug demo \
  --scenario shell-calendar-nav,finance-invoices-approvals,crm-pipeline-deal \
  --max-steps 12 \
  --max-calls 24 \
  --storage-state /path/to/staging-storage-state.json \
  --out-dir .qa-agent-out
```

## Tier 3 Framework Evaluation (Slice 2 Roadmap)

| Criterion | Midscene.js + Gemini Computer Use | Stagehand | browser-use (Python) |
| :--- | :--- | :--- | :--- |
| **Language / Monorepo Fit** | TypeScript-native; matches Ludy's monorepo, Playwright, Electron, and Expo tooling | TypeScript-native; wraps Playwright directly | Python; adds a separate runtime and dependency chain |
| **Target Platforms** | Web, Mobile (Android/iOS), and Desktop (Electron/Windows/macOS) | Web (Playwright browser contexts) | Web (Playwright/CDP via Python) |
| **Grounding Approach** | Visual-first screenshot grounding; pairs cleanly with Gemini Computer Use coordinates | Hybrid DOM/accessibility tree + LLM `act`/`extract`/`observe` with caching | Vision + DOM indexing loop |
| **Vertex AI Gemini Fit** | Supports OpenAI-compatible and native Gemini vision endpoints via runtime config | Configurable model client; works with Gemini via Vertex or compatible proxy | Native Gemini adapters, but outside our TS tooling |
| **Self-Healing & Determinism** | Good for exploratory visual journeys and screenshot assertions | Strong for schema-driven regression specs that survive selector churn | Flexible exploration, higher CI maintenance cost |
| **Recommended Role** | **Primary Tier 3 runner** for nightly/pre-release exploratory flows across Web, Mobile, and Desktop | **Secondary Tier 3 option** for brittle multi-step E2E specs needing self-healing selectors | Reference only; not adopted as primary while TS tooling covers all platforms |

## GCP Auth and ADC Setup

This repository never hardcodes GCP project IDs, API keys, service account JSON keys, or customer data. In addition, `tools/test/model-ids.test.ts` forbids hardcoded model ID literals in non-test source files, so the model ID is always supplied at runtime via `GEMINI_MODEL` or `--model`.

### Local Usage (ADC / gcloud)

```bash
export GOOGLE_CLOUD_PROJECT="<your-gcp-project-id>"
export GOOGLE_CLOUD_LOCATION="global" # or a regional location such as us-central1
export GEMINI_MODEL="<your-enabled-gemini-model-id>"
export GOOGLE_ACCESS_TOKEN="$(gcloud auth print-access-token)"

node tools/qa-agent/cli.ts \
  --base-url https://beta-app.ludy.vn \
  --org-slug demo \
  --storage-state /path/to/staging-storage-state.json \
  --out-dir .qa-agent-out
```

### Offline Dry Run (CI / Zero Credentials)

```bash
node tools/qa-agent/cli.ts --dry-run --out-dir .qa-agent-out
```

### Optional Google AI Studio Fallback

When running outside GCP IAM without a bearer token, you can supply `GEMINI_API_KEY` (or `GOOGLE_GENAI_API_KEY`) along with `GEMINI_MODEL`. The client sends the key strictly in the `x-goog-api-key` header, never in the URL query string.

### CI Authentication (Slice 2)

Use GitHub Actions OpenID Connect with GCP Workload Identity Federation (WIF) to mint short-lived access tokens scoped strictly to Vertex AI prediction on a dedicated staging QA project. Never store long-lived service account keys in repository secrets.

## Cost, Budget, and Data Safety Controls

- **Boundary note (`AGENTS.md` AI-call rule):** `AGENTS.md` restricts product runtime AI calls to `packages/agent` via an OpenAI-compatible endpoint. `tools/qa-agent/` is strictly an offline/staging developer QA CLI (never imported by runtime servers, workers, or container images; touches zero tenant DB tables or customer data). Its direct Vertex AI / Gemini `:generateContent` calls are an intentional dev-tooling exception approved under [#14474](https://github.com/DOS/Ludy/issues/14474) for multimodal vision UX evaluation.
- **Hard per-run call cap:** `--max-calls` defaults to `18` live model HTTP attempts per run (including transient `429`/`503` retries). Runs stop invoking Gemini once the attempt budget is exhausted while still recording deterministic DOM telemetry for any remaining captures and reporting reviewed vs skipped counts in `report.html` and `report.json`.
- **No customer data:** Run Tier 2 and Tier 3 exclusively against synthetic, seeded staging tenants or local Docker Compose stacks (`docker compose up`), never against real customer organizations or production personal data.
- **No PR-blocking LLM cost:** PR CI runs only Tier 1 (0 tokens) and Tier 2 unit tests / offline `--dry-run`. Live Gemini Vision runs execute on staging, nightly schedules, or pre-release checklists.
- **Human-in-the-loop action:** The QA agent never auto-fixes code, never mutates production data, and never posts GitHub issues unless a person or approved workflow explicitly passes `--create-issues --repo <owner/repo>`.
- **Retry discipline:** Requests time out after 45 seconds by default and retry at most once on transient HTTP `429` or `503` responses (no retry loops on `400`/`401`/`403` or quota exhaustion).

## Remaining Slice 2+ Milestones

1. **Seeded Staging Auth Harness:** Add a reproducible synthetic tenant fixture and Playwright `storageState` generator for authenticated Tier 2/3 sweeps on `beta-app.ludy.vn`.
2. **Stagehand Self-Healing Pilot:** Evaluate Stagehand on the highest-churn multi-step Playwright specs to reduce selector maintenance.
3. **Nightly Workflow with WIF:** Add a scheduled GitHub Actions workflow authenticating via GCP Workload Identity Federation, enforcing per-night spend caps, and publishing HTML report artifacts.
4. **Mobile and Electron Desktop Extension:** Reuse the rubric, scenario catalog, and report pipeline with Midscene.js adapters for Expo (`apps/mobile`) and Electron (`apps/desktop`) builds before major releases.
