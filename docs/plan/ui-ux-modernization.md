# UI/UX Modernization (Packages 1 to 4): Master Specification

> **Status: Accepted (owner JOY approved Option A1 on 2026-12-16).** Date: 2026-12-16. Issue: [#9197](https://github.com/DOS/Ludy/issues/9197). Line: `line:platform`, `priority:P1`.
>
> Builds on [DESIGN.md](../../DESIGN.md) (Section 3.6 Motion & Modern Web Guidance, Section 4.7 visual rhythm, Section 7 WCAG 2.2 AA, Section 9 engineering notes), [scope.md](../product/scope.md) (OPC/SME AI-first gate), and [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md) (AGPL self-hostable core). Vietnamese owner summary: [ui-ux-modernization.vi.md](ui-ux-modernization.vi.md).

---

## 1. Goal, OPC/SME Fit, and Non-Goals

### 1.1 Product goal

One-person companies (OPCs), solo founders, and accountants in Vietnam spend hours every week inside Ludy's everyday flows: triaging invoices and approvals, updating tasks and deals, replying in the multichannel Inbox, and switching across apps on laptops and phones. Today, the UI is functional and accessible, but route changes, overlays, list reorders, and dense tables still feel static or slightly abrupt compared to modern benchmarks like Linear, Vercel, and Raycast, and 38 legacy web patterns (including Vietnamese IME Enter-submit edge cases) remain in `apps/app`.

This master specification defines **four incremental, zero-bloat packages** that upgrade `packages/ui`, `apps/app`, and `apps/web` (`ludy.vn` / `ludy.so`) using **native modern web platform APIs only** (**0 KB** of heavy JavaScript animation libraries):

1. **Package 1 (`packages/ui`):** GPU-compositor motion tokens, CSS `linear()` physics spring easing (with `ease-out` fallback), tactile hover/active/focus feedback, `@starting-style` + `transition-behavior: allow-discrete` + `overlay` for all top-layer overlays (including the Vy drawer), and per-rule `prefers-reduced-motion`.
2. **Package 2 (`apps/app`):** Progressive TanStack Router View Transitions with pinned shell chrome, `defaultPreload: 'intent'`, `content-visibility: auto` + `contain-intrinsic-size` on dense tables/boards, and verified fixes for all 38 `modern-web-guidance legacy-scan` findings (including Vietnamese IME `isComposing` Enter-submit safety, autofill, and flicker-free theme switching).
3. **Package 3 (`apps/app`):** Optimistic UI (0 ms perceived latency with visible rollback on error) for idempotent everyday actions, `group-element-transitions` for list/Kanban reflow, Hovercards for quick party/document previews, layout-matched Skeleton shimmers (`CLS = 0`), and Command Palette (`Cmd/Ctrl+K`) polish.
4. **Package 4 (`apps/web`, `ludy.vn` / `ludy.so`):** Pure-CSS scroll-driven entry reveals (`animation-timeline: view()`, 0 KB JS) and smooth cross-document page transitions (`@view-transition`) keeping Lighthouse Performance and axe Accessibility green.

### 1.2 OPC/SME AI-first scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How UI/UX Modernization passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Speeds up and clarifies daily and weekly accounting, approval, CRM, Inbox, and task workflows on both desktop and phone. |
| **2. Smallest useful slice** | One person can use it with defaults and no setup | Works automatically for every user and org with zero configuration; respects OS `prefers-reduced-motion` and theme settings out of the box. |
| **3. AI part named** | Named coworker action per screen, metered via `AI_FEATURES`, 100% AI-off parity | Smooths the **Vy** drawer (`Sheet` `@starting-style` entry/exit), keeps `<CoworkerAttribution>` and `<ProposalSurface>` visually distinct, and adds zero LLM calls. Every package works 100% with AI turned off. |
| **4. Human approval** | Person approves money, messages, spend, and config | Optimistic UI applies only to reversible, idempotent workflow actions (tasks, deal stages, inbox read/snooze). Financial ledger posting, tax filing, and message sending remain server-confirmed with explicit `<Button loading>` and audit-linked toasts. |
| **5. Proportionate security & self-hosting** | Tenancy, RLS, AGPL `docker compose up` | Pure frontend CSS/DOM/Router improvements; zero new backend services, zero third-party CDNs, zero DOS-only dependencies (`ADR-0027`). |

### 1.3 Explicit non-goals

- **No heavy JS animation libraries:** Never install Framer Motion (`motion`), GSAP, Lottie, React Spring, or `scroll-timeline-polyfill`.
- **No layout-thrashing animations:** Never animate `width`, `height`, `top`, `left`, `margin`, or `padding`.
- **No decorative bounce or visual noise on routine accounting UI:** Keep `linear()` spring curves subtle and damped; never add glassmorphism, radial glows, marquees, auto-carousels, or pulsing static status badges.
- **No global `0.01ms` reduced-motion kill switch:** Replace global `* { animation-duration: 0.01ms !important }` overrides with per-rule `@media (prefers-reduced-motion: ...)` blocks.
- **No separate coworker chat drawers:** Vy remains the single conversational drawer across all apps ([DESIGN.md](../../DESIGN.md) Section 1.1).

---

## 2. Platform Standards, Accessibility & Browser Fallback Policy

Every UI PR in Packages 1 to 4 MUST ground its implementation in the official guides retrieved via `pnpx modern-web-guidance@latest retrieve "<id>"` before editing CSS or client DOM code.

### 2.1 Core technical rules

- **GPU compositor properties only (`motion`):** Animate only `transform` (including individual `translate` and `scale`) and `opacity`. Reserve `filter: blur(...)` strictly for optional brief large-sheet transitions if needed, never on small controls or dense tables.
- **Inline `linear()` easing with `ease-out` fallback (`physics-based-easing`, `natural-interactions`):** Browsers that lack `linear()` discard the declaration that uses it. Always precede `linear(...)` with an `ease-out` declaration, and write `linear(...)` inline rather than through a CSS custom property (a custom property prevents the browser from falling back to the earlier declaration at parse time).
- **Separate `transition-behavior: allow-discrete` (`animate-to-from-top-layer`):** Never place `allow-discrete` inside the `transition` shorthand, or older browsers discard the entire `transition` declaration. Always declare `transition-behavior: allow-discrete;` on its own line after `transition`.
- **Per-rule `prefers-reduced-motion` (`motion`):**
  - Use `@media (prefers-reduced-motion: no-preference)` when reduced motion removes the animation completely (opt-in spatial movement, scaling, press scale, scroll reveals, cross-document transitions).
  - Use `@media (prefers-reduced-motion: reduce)` when reduced motion adjusts parameters (e.g., shortening an overlay opacity fade to `100ms`, or disabling `::view-transition-*` animations).
  - Keep non-motion transitions (`color`, `background-color`, `border-color`) and essential loading indicators (`<Spinner>`, `<Button loading>` spinner per WCAG 2.3.3) active under reduced motion.
  - Ensure elements always reach their visible final state (`opacity: 1`) when motion is disabled, and never hang waiting for `transitionend`/`animationend` when `element.getAnimations()` is empty.

### 2.2 WCAG 2.2 AA compliance checklist

- **Focus visibility (WCAG 1.4.11, 2.4.11):** Every interactive control exposes a `:focus-visible` indicator with at least `3:1` contrast against its background in both light and dark themes, never obscured by sticky bars or clipped by `clip-path`/`mask-image`.
- **Target size (WCAG 2.5.8):** At least `24x24px` on desktop and `>= 44px` (`max-md:min-h-11`) on phone screens.
- **No hover-only actions (WCAG 2.1.1, 1.4.13):** Controls revealed on `:hover` must also appear on `:focus-within` and stay visible by default under `@media (hover: none)`.
- **Programmatic focus routing after View Transitions (`same-document-transitions`, WCAG 2.4.3):** View Transitions do not manage focus. Always route focus to the new screen's heading (`tabindex="-1"`) after DOM update or in `transition.finished.finally(...)`, preserving Ludy's existing `#2115` navigation focus rules.
- **Flash limit (WCAG 2.3.1):** Never exceed 3 flashes per second in any state, regardless of motion preference.
- **On-focus safety for Hovercards (WCAG 3.2.1):** Never call `.focus()` or use `autofocus` when a Hovercard opens on hover/focus.

### 2.3 Browser support and progressive enhancement fallback matrix

| Capability | Modern Web Guidance ID | Baseline Status | Fallback Policy in Ludy |
| --- | --- | --- | --- |
| CSS `linear()` easing | `physics-based-easing`, `natural-interactions` | Widely Available (Dec 2023; Chrome 113+, Firefox 112+, Safari 17.2+) | Declare `ease-out` before inline `linear(...)` (never via `var(--...)` in the same property). |
| `@starting-style` + `transition-behavior: allow-discrete` + `overlay` | `animate-to-from-top-layer` | Entry: Baseline (Aug 2024). Exit `overlay` + discrete `display`: Chrome/Edge 117+; limited in Firefox/Safari | Separate `transition-behavior: allow-discrete` after `transition`. Entry works across all modern browsers; exit degrades cleanly to instant close (or `[data-closing]` + `getAnimations()` helper where exit polish is required on `<dialog>`). |
| Same-document View Transitions (`document.startViewTransition`) | `same-document-transitions` | Newly Available (Oct 2025; Chrome 111+, Firefox 144+, Safari 18+) | Feature-detect `if (!document.startViewTransition)` and run the DOM update immediately with focus routing. |
| `view-transition-class` | `group-element-transitions` | Newly Available (Oct 2025; Chrome 125+, Firefox 144+, Safari 18.2+) | Unsupported browsers ignore class selectors and execute base transitions or instant DOM updates. |
| `content-visibility: auto` + `contain-intrinsic-size` | `interactions-in-complex-layouts` | Newly Available (Sep 2025; Chrome 108+, Firefox 130+, Safari 26+) | Pair with `@supports not (content-visibility: auto) { contain: layout style paint; }`. |
| IME `KeyboardEvent.isComposing` | `ime-safe-enter-submit` | Chrome 56+, Edge 79+, Firefox 31+; Safari event-order bug (WebKit 165004) | Guard custom Enter handlers with `event.isComposing \|\| event.keyCode === 229` (or a `50ms` `compositionend` `event.timeStamp` window when avoiding `keyCode`). |
| Scroll-driven `animation-timeline: view()` + `animation-range: entry` | `scroll-entry-exit-effects` | Newly Available (Oct 2026; Chrome 115+, Safari 26+, Firefox 159+) | Gate inside `@media (prefers-reduced-motion: no-preference)` and `@supports ((animation-timeline: view()) and (animation-range: entry))`. Decorative reveals remain visible (`opacity: 1`) with 0 KB JS fallback. Never install `scroll-timeline-polyfill`. |
| Cross-document `@view-transition { navigation: auto; }` | `cross-document-transitions` | Limited (Chrome 126+, Edge 126+, Safari 18.2+; unsupported in Firefox) | Pure progressive enhancement inside `@media (prefers-reduced-motion: no-preference)`; unsupported browsers perform normal instant navigation. |
| Hovercards (`popover="hint"` / `interestfor` / anchor positioning) | `hovercard` | `popover` Baseline (Jan 2025); anchor positioning Baseline (Jan 2026); `interestfor` limited | Use `@ludy/ui` Base UI `Popover`/`HoverCard` or progressive `interestfor` enhancement with explicit `role="tooltip"` + `aria-describedby`; link click always navigates normally. |

---

## 3. Package Specifications

### 3.1 Package 1 (`packages/ui`): Zero-Bloat Physics Motion & Tactile Primitives

**Target files:** `packages/ui/src/styles/globals.css`, `packages/ui/src/components/{button,dialog,sheet,popover,dropdown-menu,tooltip,toast,segmented-control}.tsx`, `packages/ui/test/spinner-reduced-motion.test.ts`, `DESIGN.md` front matter (synced with CSS in Package 1 PR).

1. **Compositor-only motion tokens & durations:**
   - Standardize four restrained duration tokens in `packages/ui/src/styles/globals.css`:
     - `--motion-instant: 100ms` (press feedback, reduced-motion fade)
     - `--motion-fast: 150ms` (buttons, hover/focus, small tooltips, segmented thumb)
     - `--motion-base: 220ms` (dialogs, popovers, dropdowns, toasts)
     - `--motion-sheet: 280ms` (side drawers/sheets including the Vy drawer)
   - Keep `ease-out` as the universal fallback before any inline `linear(...)` spring curve. Example damped spring for popovers/dialogs (subtle overshoot `1.03`, never cartoonish bounce):
     - Fallback: `transition-timing-function: ease-out;`
     - Modern override (inline): `transition-timing-function: linear(0, 0.42 18%, 1.03 45%, 0.99 72%, 1);`
   - Never apply spring overshoot to `opacity` (causes flicker above `1` or below `0`).
2. **Tactile controls (`natural-interactions`):**
   - Give interactive buttons and segmented controls distinct hover, active, and focus states:
     - Active press feedback: `scale: 0.97` inside `@media (prefers-reduced-motion: no-preference)` (replacing brittle `translate-y-px` where appropriate, while keeping `no-scale-on-hover` intact).
     - `:focus-visible`: `2px` ring using `--ring` (`>= 3:1` contrast in both light and dark themes) with `2px` offset.
     - Card/row contextual actions revealed on hover also appear on `:focus-within` and stay visible under `@media (hover: none)`.
3. **Native `@starting-style` + `transition-behavior: allow-discrete` for top-layer overlays (`animate-to-from-top-layer`):**
   - Upgrade `Dialog`, `Sheet` / `Drawer` (including the **Vy** drawer), `Popover`, `DropdownMenu`, `Tooltip`, and `Toast` to animate `opacity` and `transform`/`translate`/`scale` natively from `@starting-style` with `transition-property: opacity, transform, display, overlay;` and separate `transition-behavior: allow-discrete;`.
   - Open Popovers and DropdownMenus from the corner touching their trigger (`transform-origin` aligned with placement).
   - Animate `::backdrop` opacity cleanly with `@starting-style` and `allow-discrete`.
   - Under `@media (prefers-reduced-motion: reduce)`: omit spatial `scale`/`translate` transforms and keep a short `100ms` opacity fade so overlays stay calm and never flash.
4. **Retire global `0.01ms` reduced-motion hack:**
   - Remove `* { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }` from `packages/ui/src/styles/globals.css`.
   - Replace with per-rule `@media (prefers-reduced-motion: no-preference)` / `@media (prefers-reduced-motion: reduce)` on every animated primitive, updating `packages/ui/test/spinner-reduced-motion.test.ts` and `DESIGN.md` front matter in the same PR so `tools/test/design-tokens.test.ts` stays green.

### 3.2 Package 2 (`apps/app`): View Transitions, Intent Preload, Complex-Layout INP & 38 `legacy-scan` Fixes

**Target files:** `apps/app/src/router.tsx`, `apps/app/src/routes/org-layout.tsx`, `apps/app/src/components/{app-nav,command-palette,vy-drawer,form-panel}.tsx`, `apps/app/src/lib/theme-runtime.ts`, `apps/app/public/assets/theme-boot.js`, dense table/Kanban views, and all files flagged by `legacy-scan`.

1. **Progressive TanStack Router View Transitions (`same-document-transitions`):**
   - Enable progressive same-document View Transitions in TanStack Router (`defaultViewTransition` gated by `typeof document !== 'undefined' && 'startViewTransition' in document` and `!matchMedia('(prefers-reduced-motion: reduce)').matches`).
   - Pin persistent shell chrome so it stays rock-solid during route transitions: assign `view-transition-name: ludy-top-bar` to the `48px` Global Top Bar and `view-transition-name: ludy-sidebar` to the `240px` sidebar, while `<main>` performs a crisp `150ms` cross-fade.
   - Enforce `@media (prefers-reduced-motion: reduce)` disabling `::view-transition-group(*)`, `::view-transition-old(*)`, and `::view-transition-new(*)`.
   - Preserve programmatic focus routing to the new screen heading (`#2115`) inside `transition.finished.finally(...)` (and synchronously in the non-View-Transition fallback path).
2. **Intent preloading (`defaultPreload: 'intent'`):**
   - Configure TanStack Router `defaultPreload: 'intent'` with a sensible `defaultPreloadDelay` (e.g. `50ms`) and `defaultPreloadStaleTime` (`30_000ms`) so hovering or keyboard-focusing sidebar links and entity rows warms route code chunks and oRPC loader queries before click.
3. **Complex-layout INP optimization (`interactions-in-complex-layouts`):**
   - Apply `content-visibility: auto` + `contain-intrinsic-size: auto <est-height>` (with `@supports not (content-visibility: auto) { contain: layout style paint; }`) to:
     - Kanban columns in Projects and CRM Deal pipelines (`contain-intrinsic-size: auto 300px auto 720px`)
     - Long data table row groups / virtualized sections in Finance (vouchers, journal entries, bank statements), CRM contacts, and Notifications/Inbox feeds
   - Keep `contain-intrinsic-size` close to actual rendered dimensions (`36px` per standard table row) so scrollbar jumps and CLS remain `0`.
4. **Verified fixes for all 38 `modern-web-guidance legacy-scan` findings:**
   - Run `pnpx modern-web-guidance@latest legacy-scan apps/app` at the start and end of the slice and drive the count from **38 to 0** (or explicitly document any intentional exception with rationale).
   - **Priority 1 - Vietnamese IME Enter-submit safety (`ime-safe-enter-submit`):**
     - Audit and fix every custom `onKeyDown` handler acting on `Enter` in `<textarea>` and `<input>` across `apps/app` (Vy chat/prompt bar, CRM/Engage Inbox composer, Notes/Tasks inline rename, Command Palette, modal forms).
     - Guard every handler with `if (event.isComposing || event.keyCode === 229) return;` (or `event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229` in React synthetic events) before submitting, and call `event.preventDefault()` on actual submit so Telex/VNI Vietnamese diacritic confirmation never sends partial words on Safari, Chrome, or Firefox.
     - Always keep an explicit `<button type="submit">` alongside keyboard shortcuts.
   - **Priority 2 - Autofill & form accessibility:**
     - Add canonical `autoComplete` attributes on auth, org, contact, and billing forms; ensure OTP/step-up inputs support paste and password managers (WCAG 3.3.8).
   - **Priority 3 - Flicker-free dark-mode toggle & theme sync:**
     - Keep `theme-boot.js` pre-paint `<html class="dark">` and `colorScheme` sync atomic; ensure toggling Light/Dark/System in `AccountPopover` or Command Palette does not trigger unintended transition flashes on background/border tokens.
   - **Priority 4 - Remaining legacy CSS/DOM items:**
     - Clean up any remaining `legacy-scan` items (focus-outline removals without replacements, legacy scroll/overflow or modal patterns) with unit/Playwright regression coverage in CI.

### 3.3 Package 3 (`apps/app`): Optimistic UI, Group Reflow, Hovercards, CLS=0 Skeletons & Cmd+K Polish

**Target files:** `apps/app/src/routes/{my-work,tasks,projects,crm,inbox,approvals}*`, `packages/ui/src/components/{hover-card,skeleton}.tsx`, `apps/app/src/components/command-palette.tsx`.

1. **Optimistic UI with deterministic rollback (0 ms feedback):**
   - Follow `DESIGN.md` Section 9: update TanStack Query cache optimistically **only** for idempotent kernel commands (`Runtime.execute()`) with visible rollback + error toast on failure:
     - **Tasks (`My work`, `Team tasks`, `Projects`):** toggle done (`X`), change status/priority, move Kanban card, reorder.
     - **CRM Deals:** move deal between pipeline stages (pointer drag and keyboard stage select).
     - **Multichannel Inbox & Notifications:** mark read/unread, snooze, assign owner.
     - **Approvals triage:** non-financial snooze/filter/tag updates. (Financial ledger approval/posting and external message sending stay server-confirmed with `<Button loading>` so money and message invariants are never misrepresented.)
   - Snapshot previous query cache in `onMutate`, restore in `onError` with a plain Vietnamese error toast, and reconcile via `invalidateQueries` / SSE stream in `onSettled`.
2. **Smooth list and Kanban reflow (`group-element-transitions`):**
   - On Task lists, Kanban columns, and Deal boards, wrap local add/remove/reorder DOM updates in `document.startViewTransition` (feature-detected and reduced-motion guarded).
   - Assign a unique `view-transition-name` per visible item (`task-<id>`, `deal-<id>`) and shared `view-transition-class: ludy-list-item`.
   - Set `:root { view-transition-name: none; }` during local list transitions and `::view-transition { pointer-events: none; }` so the rest of the workspace remains immediately clickable.
   - Style added/removed items via `::view-transition-new(.ludy-list-item):only-child` (`ease-out`) and `::view-transition-old(.ludy-list-item):only-child` (`ease-in`).
3. **Quick-preview Hovercards (`hovercard`):**
   - Introduce `@ludy/ui` `HoverCard` for supplemental previews on:
     - **Party links** (Customer / Vendor name -> MST, phone/email, open AR/AP balance formatted via `format.ts`)
     - **Document / Voucher links** (Invoice number -> status chip, issue date, total amount, linked party)
   - Show on hover and keyboard focus after a calm delay (`200ms` open, `100ms` close; `0ms` when moving across sibling triggers), positioned with viewport-aware flip, explicit `role="tooltip"` + `aria-describedby`, never moving focus on open (WCAG 3.2.1), and never containing essential information unavailable by clicking the link.
4. **Layout-matched Skeleton shimmers (`CLS = 0`):**
   - Standardize skeleton presets matching exact component geometry (`36px` table rows, `StatStrip` KPI cards, `PageHeader`, `EntityHeaderBar`, 2-column Notifications detail pane) so loading-to-loaded transitions produce `CLS = 0`.
   - Use a subtle compositor-only `opacity` pulse gated by `@media (prefers-reduced-motion: no-preference)`.
5. **Command Palette (`Cmd/Ctrl+K`) polish:**
   - Apply `@starting-style` entry/exit from Package 1, Vietnamese IME-safe Enter selection from Package 2, instant accent-insensitive filtering with zero height jump (fixed max-height scroll region), and clear keyboard hint footer (`↑↓`, `Enter`, `Esc`).

### 3.4 Package 4 (`apps/web`, `ludy.vn` / `ludy.so`): Pure-CSS Scroll Reveals & Cross-Document Transitions

**Target files:** `apps/web/src/app/globals.css`, `apps/web/src/components/{home,apps}/*`, `apps/web/test/{perf,a11y}.spec.ts`.

1. **Pure-CSS scroll-driven entry reveals (`scroll-entry-exit-effects`):**
   - Add progressive scroll-entry reveals for marketing sections and product visuals using `animation-timeline: view()` and `animation-range: entry 0% entry 35%`, animating only `opacity` and `translate: 0 12px` -> `0 0` (**0 KB client JS**).
   - Wrap strictly in BOTH guards:
     ```css
     @media (prefers-reduced-motion: no-preference) {
       @supports ((animation-timeline: view()) and (animation-range: entry)) {
         /* scroll-entry keyframes and view() timeline */
       }
     }
     ```
   - Declare `animation-timeline` and `animation-range` **after** the `animation` shorthand so the shorthand never resets them.
   - **Content-at-rest invariant (`DESIGN.md` Section 3.6):** Elements default to `opacity: 1; translate: 0 0;` outside the `@supports` block, so unsupported browsers, reduced-motion users, and crawlers see 100% visible content with zero JS observer and zero blank sections.
2. **Cross-document page transitions (`cross-document-transitions`):**
   - Opt in inside `apps/web/src/app/globals.css`:
     ```css
     @media (prefers-reduced-motion: no-preference) {
       @view-transition {
         navigation: auto;
       }
     }
     ```
   - Pin the marketing site `<header>` (`view-transition-name: site-header`) so navigating between `/`, `/cong-tac`, `/ke-toan`, `/engage`, `/nhan-su`, and `/esign` keeps the header steady while page content cross-fades cleanly (`180ms ease-out`).
   - Retire the global `1ms !important` reduced-motion override in `apps/web/src/app/globals.css` in favor of per-rule `@media (prefers-reduced-motion: no-preference)` (updating `DESIGN.md` front matter in the same PR so `design-tokens.test.ts` stays green).
3. **Performance & Accessibility CI gate:**
   - Verify `apps/web/test/perf.spec.ts` (LCP `< 2.5s`, INP `< 200ms`, CLS `< 0.1`, 0 KB added client JS on static sections) and `apps/web/test/a11y.spec.ts` (axe zero violations at 360px and desktop in both light and dark themes) pass in GitHub Actions CI.

---

## 4. Ordered Implementation Slice Table

Each slice ships as one focused PR targeting `dev`, verified by CI (typecheck, unit/invariant tests, Playwright a11y/perf).

| Slice | Package | Scope & Primary Target Files | Key Verification / CI Gate | Depends On |
| --- | --- | --- | --- | --- |
| **Slice 0** | Spec & Design System | `docs/plan/ui-ux-modernization.md`, `docs/plan/ui-ux-modernization.vi.md`, `DESIGN.md` (`#9197`) | `pnpm docs:check`, `node tools/ci/pii-scan.mjs`, CI `Docs check` + `design-tokens.test.ts` | Owner A1 approval (done 2026-12-16) |
| **Slice 1** | Package 1 (`packages/ui`) | Motion tokens, inline `linear()` spring + `ease-out` fallback, tactile `:active` (`scale: 0.97`) & `:focus-visible`, `@starting-style` + `allow-discrete` + `overlay` on `Dialog`/`Sheet`/`Vy drawer`/`Popover`/`DropdownMenu`/`Tooltip`/`Toast`, per-rule `prefers-reduced-motion` replacing global `0.01ms` | CI `design-tokens.test.ts`, `spinner-reduced-motion.test.ts`, `no-border-with-shadow.test.ts`, Playwright a11y + reduced-motion checks | Slice 0 |
| **Slice 2** | Package 2A (`apps/app`) | Fix all 38 `modern-web-guidance legacy-scan` findings: Vietnamese IME `isComposing \|\| keyCode === 229` Enter-submit safety, form autofill/paste, flicker-free dark-mode toggle, remaining legacy patterns | `pnpx modern-web-guidance@latest legacy-scan apps/app` at 0 findings; CI unit + Playwright IME/theme tests | Slice 0 |
| **Slice 3** | Package 2B (`apps/app`) | TanStack Router progressive View Transitions (pinned Top Bar & sidebar, focus routing), `defaultPreload: 'intent'`, `content-visibility: auto` + `contain-intrinsic-size` on dense tables & Kanban columns | CI Playwright navigation/focus (`#2115`) & INP/layout checks | Slice 1 |
| **Slice 4** | Package 3A (`apps/app`) | Optimistic UI (0 ms feedback + rollback toast) for Tasks, CRM Deals, Inbox/Notifications, non-financial Approvals triage; `group-element-transitions` for list/Kanban reflow | CI unit + Playwright optimistic rollback & keyboard/drag parity (WCAG 2.5.7) | Slice 1, Slice 3 |
| **Slice 5** | Package 3B (`apps/app` + `packages/ui`) | `HoverCard` for Party & Document quick previews (ARIA `role="tooltip"` + `aria-describedby`), `CLS = 0` layout-matched Skeletons, `Cmd/Ctrl+K` Command Palette polish | CI Playwright a11y (`axe`), zero CLS on table/overview load, IME-safe `Cmd+K` | Slice 1, Slice 2 |
| **Slice 6** | Package 4 (`apps/web`) | Pure-CSS `animation-timeline: view()` + `animation-range: entry` scroll reveals (0 KB JS), `@view-transition { navigation: auto; }` cross-document transitions, per-rule `prefers-reduced-motion` replacing global `1ms` | CI `apps/web/test/perf.spec.ts`, `apps/web/test/a11y.spec.ts`, `design-tokens.test.ts` | Slice 0 |

---

## 5. Governance & Verification Workflow

- **Mandatory Modern Web Guidance check:** Before writing or modifying HTML, CSS, or client-side DOM interactions in `packages/ui`, `apps/app`, or `apps/web`, agents MUST run `pnpx modern-web-guidance@latest search "<topic>"` and `pnpx modern-web-guidance@latest retrieve "<guide-id>"` and follow the retrieved fallback and accessibility rules.
- **Local resource hygiene (owner order 2026-11-26):** Run only fast local checks (`pnpm lint`, `pnpm docs:check`, `node tools/ci/pii-scan.mjs`, `node tools/ui-colors.mjs`, `pnpx modern-web-guidance@latest legacy-scan`). Let GitHub Actions CI run typecheck, Vitest, and Playwright.
- **Review checklist:** Every implementation PR's `## Acceptance` section documents all six review dimensions (correctness, security/auth, tenancy, money, performance, accessibility) plus visual verification at `360px` and `1280px` in both light and dark themes and with `prefers-reduced-motion: reduce`.
