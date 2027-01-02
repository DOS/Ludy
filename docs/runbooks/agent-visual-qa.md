# Agent Visual QA Runbook (#14473)

Ludy uses a 3-tier hybrid QA gate to catch layout regressions, visual polish defects, and real user-flow failures before every `dev -> main` promotion and after every Production deploy.

## 3-Tier QA Architecture

| Tier | Mechanism | Cost & Cadence | Scope | Owner / Executor |
| --- | --- | --- | --- | --- |
| Tier 1 | CI Playwright Layout Invariant Sweep (`e2e/tests/layout-invariants-sweep.spec.ts`) | 0 tokens, every PR and push to `dev` | Deterministic DOM and runtime checks across 14 core authenticated routes, 3 viewports (`1440x900`, `1180x800`, `375x812`), Light and Dark modes | Automated CI shard (`e2e.yml`) |
| Tier 2 | GCP Vertex AI / Gemini Multimodal Vision UX Critic (`tools/qa-agent/`, delivered in the companion framework issue) | Metered Vertex AI call, before every `dev -> main` promotion and post-deploy | Full-page screenshot capture + visual rubric critique (clipping, contrast, hierarchy, dark-mode surfaces, overlapping chrome, Vietnamese truncation) | Release PO / QA agent |
| Tier 3 | Midscene.js + Gemini Computer Use exploratory QA | Metered Gemini call, nightly and major releases | Goal-driven end-to-end exploratory flows across Web, Mobile, and Desktop surfaces | QA automation / Release PO |

## Tier 1: Deterministic CI Layout Invariants

`e2e/tests/layout-invariants-sweep.spec.ts` runs automatically inside the existing Playwright CI shards (no workflow or config edits required; `tools/ci/e2e-shards.mjs` discovers all `e2e/tests/*.spec.ts` files).

### Covered Matrix

- **Routes (14):** `vy`, `messenger`, `mail`, `calendar`, `meetings`, `tasks`, `my-work`, `notes`, `accounting` (Finance), `social/inbox` (CRM compact-dock route), `deals` (CRM), `hr/employees` (HR), `sign/envelopes` (eSign), and `settings`.
- **Viewports (3):**
  - `1440x900` (desktop)
  - `1180x800` (Mac/laptop breakpoint where `md:pb-16` compact Vy dock gutter activates between `md` and `xl`)
  - `375x812` (mobile)
- **Themes (2):** `light` and `dark` (applied via `localStorage` key `ludy-theme` before navigation so boot styling is tested too).

### Hard Failure Assertions

1. **Zero nested active vertical scrollbars:** `[data-app-shell-scroller]` must not overflow vertically (`scrollHeight > clientHeight + 1`) while a descendant pane (`>= 100x100px`) also overflows vertically, and no two active vertical scrollers may sit adjacent along the right edge (`rightDelta <= 48px`, `verticalOverlap >= 80px`).
2. **Zero horizontal overflow:** `scrollWidth <= clientWidth + 1` on `document.documentElement` (vs `window.innerWidth`), `[data-app-shell-scroller]`, `main#main-content`, and self-clipping (`overflow-x-hidden` / `overflow-x-clip`) route roots such as `calendar-page`, leaving intentional `overflow-x-auto` containers exempt.
3. **Zero runtime errors:** zero `console.error`, zero uncaught `pageerror`, and zero HTTP `>= 400` responses during the sweep (no blanket error ignores).
4. **Zero clipped or overlapping topbar primary actions:** desktop `global-top-bar` requires `+`, bell, and `?` to be present and visible, and verifies that every visible topbar control (including Vy on non-`/vy` routes, AI meter pill, search, and home) plus bell/What's New badges remain within topbar and viewport bounds and non-overlapping.
5. **Mobile header touch targets (`375x812`):** every visible control in `phone-header` must be at least `44x44px` (`43.5px` rounding tolerance), unclipped, and non-overlapping.
6. **Exact route confirmation and active dock gutter:** each navigation must land on its expected pathname (catching silent module redirects to `/vy`), and the sweep mocks `**/api/rpc/ai/meter` as enabled (`aiOn: true`) and asserts `data-vy-dock-compact="true"` on `social/inbox` at `1180x800` so the `md:pb-16 xl:pb-0` gutter is always exercised in CI.

Calendar is strictly enforced with zero skip or permanent exemption. If a layout PR hits a real regression on Calendar or any other core route, fix the root cause in the owning route PR rather than silencing the sweep.

## Tier 2: Gemini Vision UX Critic (Pre-Promotion & Post-Deploy)

> **Data boundary (mandatory):** Never capture or upload screenshots containing real customer or tenant data (Mail, Finance, CRM, HR, eSign, signatures, or personal records) to Vertex AI / Gemini. Always run Tier 2 and Tier 3 against a dedicated **synthetic throwaway QA tenant** seeded with fake data. If a visual review must ever inspect a non-synthetic screen, redact sensitive regions locally, classify the capture, and confirm an approved no-training, zero-retention processor agreement (and tenant approval where required) before upload.

Run Tier 2 (using the `tools/qa-agent/` harness from the companion framework issue) against a **synthetic QA org** on the target `beta` or `pilot` deployment:

1. Capture clean screenshots of the core authenticated routes (using only the synthetic QA tenant) at `1440x900`, `1180x800`, and `375x812` in both Light and Dark modes (plus key changed feature screens for the release).
2. Submit those synthetic-only screenshots to the Vertex AI / Gemini multimodal UX critic using the fixed rubric (never against live customer tenants):
   - Clipped, truncated, or colliding Vietnamese labels and badges.
   - Double scrollbars, dead whitespace, or obstructed bottom actions (including the Vy floating dock).
   - Dark-mode contrast failures, invisible borders, or light-only card leaks.
   - Visual hierarchy and responsive alignment on `1180px` laptop and `375px` phone widths.
3. Review every flagged screenshot with a human-readable summary and delete temporary captures after triage. Confirmed P0/P1 defects block promotion; P2/P3 polish items become tracked follow-up issues.

## Tier 3: Midscene.js + Gemini Computer Use (Nightly & Major Releases)

Run Tier 3 exploratory sweeps nightly and before major milestone releases:

1. Execute goal-oriented scenarios across Web, Mobile, and Desktop using natural-language task prompts (e.g., draft and send a message, schedule a meeting/event, inspect approvals, switch themes, navigate back and forth on mobile width).
2. Verify visual recovery from empty states, inline validation errors, and dialog open/close transitions.
3. Collect step recordings/screenshots for any failed or ambiguous step and file reproducible issues with exact route, viewport, theme, and role.

## Pre-Release Execution Checklist

Before merging a `dev -> main` promotion PR:

- [ ] **Tier 1:** Required `Playwright on docker compose` CI check is green on the promotion candidate SHA, including `layout-invariants-sweep.spec.ts` (zero skips, zero Calendar exemptions).
- [ ] **Tier 2:** Vision UX Critic report reviewed with 0 open P0/P1 visual defects across `1440x900`, `1180x800`, and `375x812` in Light and Dark modes.
- [ ] **Tier 3 (major release or nightly check):** Latest exploratory run has no unresolved P0/P1 flow blockers across Web/Mobile/Desktop.
- [ ] **Evidence:** Attach or link the CI run URL, Tier 2 screenshot findings summary, and any filed P2/P3 follow-up issue numbers in the promotion PR `## Acceptance` section.

After every Production deploy:

- [ ] Run the existing live preflight (`docs/runbooks/live-preflight.md`).
- [ ] Re-run Tier 2 screenshot verification on core routes using only the dedicated synthetic QA tenant on the live origin (never real tenant data), or confirm Tier 2 passed cleanly on the identical promoted artifact.
- [ ] Confirm zero P0/P1 layout regressions, zero console/page errors, and zero HTTP `>= 400` responses before marking promoted issues done.

## Responsibilities

| Role | Responsibility |
| --- | --- |
| Feature PR Author / Worker | Keep Tier 1 green; never skip or weaken layout invariants; fix regressions at the source |
| Release PO | Enforce all 3 tiers on `dev -> main` promotions, verify evidence links, and block promotion on P0/P1 defects |
| Owner (JOY) | Approve major-release exceptions only if a non-critical visual issue is explicitly deferred |

## Troubleshooting Tier 1 Failures

- **`nested active vertical scrollbar` or `adjacent right-edge vertical scrollbars`:** Check whether a full-bleed route is missing height constraints (`flex-1 min-h-0 overflow-hidden`) or receiving extra bottom padding (such as `md:pb-16` at `1180x800`) that forces `[data-app-shell-scroller]` to overflow while an inner pane already scrolls.
- **`horizontal overflow`:** Inspect wide tables, unbreakable Vietnamese strings, fixed-width toolbars, or popovers missing `min-w-0` / `overflow-x-clip`.
- **`header control clipped` or `header controls overlap`:** Check `global-top-bar` utility cluster spacing at `1180px` width when optional pills (AI meter, Notetaker) render beside `+`, Bell, and `?`.
- **`mobile header control below 44px touch target`:** Ensure every interactive control in `phone-header` uses `size-11` or `min-h-11 min-w-11`.
- **`console.error` / `pageerror` / `http >= 400`:** Inspect the Playwright trace and stack logs for the reported `(theme, route, viewport)` context; fix the failing API call or runtime error rather than adding ignore filters.
