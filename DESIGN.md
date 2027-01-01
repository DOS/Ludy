---
name: "Ludy"
version: "4.7"
date: "2026-12-16"
# Machine-readable tokens of the design system, for design tools and coding agents. Everything outside `rules` is copied
# from the CSS files and checked against them by tools/test/design-tokens.test.ts, so it cannot drift: when a value here
# and the CSS disagree, the CSS is right and this block is fixed. `rules` holds the values that DESIGN.md decides in prose
# (the CSS has no token for them); the test only checks that each one still appears in the text below.
colors:
  # packages/ui/src/styles/globals.css: light on :root, dark on .dark. Used by apps/app and packages/ui.
  app:
    light:
      background: "oklch(1 0 0)"
      foreground: "oklch(0.141 0.004 285.8)"
      card: "oklch(1 0 0)"
      card-foreground: "oklch(0.141 0.004 285.8)"
      popover: "oklch(1 0 0)"
      popover-foreground: "oklch(0.141 0.004 285.8)"
      primary: "oklch(0.49 0.22 290)"
      primary-foreground: "oklch(1 0 0)"
      secondary: "oklch(0.965 0.005 290)"
      secondary-foreground: "oklch(0.141 0.004 285.8)"
      muted: "oklch(0.965 0.005 290)"
      muted-foreground: "oklch(0.45 0.016 285)"
      subtle-foreground: "oklch(0.53 0.014 285)"
      accent: "oklch(0.965 0.005 290)"
      accent-foreground: "oklch(0.141 0.004 285.8)"
      destructive: "oklch(0.53 0.2 25)"
      success: "oklch(0.47 0.085 172)"
      warning: "oklch(0.52 0.12 62)"
      link: "oklch(0.46 0.2 290)"
      brand: "oklch(0.475 0.233 288.7)"
      brand-lip: "oklch(0.379 0.181 287.8)"
      brand-ink: "oklch(1 0 0)"
      brand-spark: "oklch(0.583 0.105 177.1)"
      brand-spark-lip: "oklch(0.47 0.084 178.1)"
      brand-spark-ink: "oklch(1 0 0)"
      border: "oklch(0.915 0.007 290)"
      input: "oklch(0.88 0.008 290)"
      field-border: "oklch(0.62 0.01 290)"
      ring: "oklch(0.55 0.2 290)"
      chart-1: "oklch(0.811 0.101 293.6)"
      chart-2: "oklch(0.606 0.219 292.7)"
      chart-3: "oklch(0.541 0.247 293)"
      chart-4: "oklch(0.491 0.241 292.6)"
      chart-5: "oklch(0.475 0.233 288.7)"
      sidebar: "oklch(0.955 0.004 290)"
      sidebar-foreground: "oklch(0.141 0.004 285.8)"
      sidebar-primary: "oklch(0.49 0.22 290)"
      sidebar-primary-foreground: "oklch(1 0 0)"
      sidebar-accent: "oklch(0.915 0.006 290)"
      sidebar-accent-foreground: "oklch(0.141 0.004 285.8)"
      sidebar-border: "oklch(0.915 0.007 290)"
      sidebar-ring: "oklch(0.55 0.2 290)"
      scrollbar: "oklch(0.72 0.012 290)"
      proposal: "oklch(0.5 0.13 245)"
      image-surface: "oklch(1 0 0)"
      label-red: "oklch(0.52 0.19 25)"
      label-orange: "oklch(0.56 0.15 50)"
      label-yellow: "oklch(0.55 0.11 90)"
      label-green: "oklch(0.52 0.13 145)"
      label-teal: "oklch(0.52 0.09 190)"
      label-blue: "oklch(0.52 0.15 255)"
      label-purple: "oklch(0.5 0.18 300)"
      label-pink: "oklch(0.55 0.18 350)"
    dark:
      background: "oklch(0.238 0.003 260)"
      foreground: "oklch(0.942 0.002 260)"
      card: "oklch(0.268 0.003 260)"
      card-foreground: "oklch(0.942 0.002 260)"
      popover: "oklch(0.298 0.004 260)"
      popover-foreground: "oklch(0.942 0.002 260)"
      primary: "oklch(0.75 0.13 293)"
      primary-foreground: "oklch(0.17 0.03 290)"
      secondary: "oklch(0.282 0.004 260)"
      secondary-foreground: "oklch(0.942 0.002 260)"
      muted: "oklch(0.278 0.003 260)"
      muted-foreground: "oklch(0.768 0.005 260)"
      subtle-foreground: "oklch(0.695 0.006 260)"
      accent: "oklch(0.31 0.004 260)"
      accent-foreground: "oklch(0.942 0.002 260)"
      destructive: "oklch(0.74 0.16 20)"
      success: "oklch(0.8 0.1 172)"
      warning: "oklch(0.83 0.13 80)"
      link: "oklch(0.8 0.11 293)"
      brand: "oklch(0.562 0.224 291.1)"
      brand-lip: "oklch(0.45 0.192 290.2)"
      brand-ink: "oklch(1 0 0)"
      brand-spark: "oklch(0.646 0.119 175.1)"
      brand-spark-lip: "oklch(0.504 0.091 176.7)"
      brand-spark-ink: "oklch(1 0 0)"
      border: "oklch(0.325 0.004 260)"
      input: "oklch(0.355 0.005 260)"
      field-border: "oklch(0.58 0.006 260)"
      ring: "oklch(0.75 0.13 293)"
      chart-1: "oklch(0.811 0.101 293.6)"
      chart-2: "oklch(0.606 0.219 292.7)"
      chart-3: "oklch(0.541 0.247 293)"
      chart-4: "oklch(0.491 0.241 292.6)"
      chart-5: "oklch(0.475 0.233 288.7)"
      sidebar: "oklch(0.205 0.002 260)"
      sidebar-foreground: "oklch(0.942 0.002 260)"
      sidebar-primary: "oklch(0.75 0.13 293)"
      sidebar-primary-foreground: "oklch(0.17 0.03 290)"
      sidebar-accent: "oklch(0.272 0.003 260)"
      sidebar-accent-foreground: "oklch(0.942 0.002 260)"
      sidebar-border: "oklch(0.305 0.004 260)"
      sidebar-ring: "oklch(0.75 0.13 293)"
      scrollbar: "oklch(0.49 0.005 260)"
      proposal: "oklch(0.78 0.11 245)"
      image-surface: "oklch(1 0 0)"
      label-red: "oklch(0.74 0.15 25)"
      label-orange: "oklch(0.79 0.13 55)"
      label-yellow: "oklch(0.86 0.13 95)"
      label-green: "oklch(0.8 0.14 145)"
      label-teal: "oklch(0.8 0.1 190)"
      label-blue: "oklch(0.76 0.12 255)"
      label-purple: "oklch(0.76 0.13 300)"
      label-pink: "oklch(0.78 0.13 350)"
    roles:
      background: "Page canvas."
      foreground: "Primary text."
      card: "Raised panels, cards, table containers."
      card-foreground: "Text on a card."
      popover: "Overlays: menus, popovers, dialogs (tier-3 surface in dark mode)."
      popover-foreground: "Text on an overlay."
      primary: "The one accent: the primary action, focus, current selection. Never decoration."
      primary-foreground: "Text and icons on primary."
      secondary: "Fill of secondary buttons and quiet panels."
      secondary-foreground: "Text on secondary."
      muted: "Quiet fills: hover rows, tinted blocks."
      muted-foreground: "Secondary text."
      subtle-foreground: "Captions that may be skipped; only where it still reaches 4.5:1."
      accent: "Hover and selected fill of menu items and rows. A neutral, not the brand accent."
      accent-foreground: "Text on accent."
      destructive: "Error and reject."
      success: "Balanced and approved (teal)."
      warning: "Needs review."
      link: "Link text."
      brand: "Logo mark only: the violet keys."
      brand-lip: "Logo mark only: the lips of the violet keys."
      brand-ink: "Logo mark only: the letters L, U and D."
      brand-spark: "Logo mark only: the teal Y key (Vy)."
      brand-spark-lip: "Logo mark only: the lip of the Y key."
      brand-spark-ink: "Logo mark only: the letter Y."
      border: "Hairlines of cards and dividers; never a field boundary."
      input: "Field fills."
      field-border: "Border of fields and checkboxes; at least 3:1 against background, card and popover."
      ring: "Focus ring."
      chart-1: "Data series 1 (sequential ramp)."
      chart-2: "Data series 2."
      chart-3: "Data series 3."
      chart-4: "Data series 4."
      chart-5: "Data series 5."
      sidebar: "Sidebar surface."
      sidebar-foreground: "Sidebar text."
      sidebar-primary: "Sidebar current item."
      sidebar-primary-foreground: "Text on the sidebar current item."
      sidebar-accent: "Sidebar hover fill."
      sidebar-accent-foreground: "Text on the sidebar hover fill."
      sidebar-border: "Sidebar dividers."
      sidebar-ring: "Sidebar focus ring."
      scrollbar: "The thumb of every scrollbar."
      proposal: "AI-proposed data nobody has approved yet: badge and dashed outline."
      image-surface: "Behind an image made for a white page, in either theme."
      label-red: "Post label hue."
      label-orange: "Post label hue."
      label-yellow: "Post label hue."
      label-green: "Post label hue."
      label-teal: "Post label hue."
      label-blue: "Post label hue."
      label-purple: "Post label hue."
      label-pink: "Post label hue."
  # apps/web/src/app/globals.css: light on :root, dark on :root[data-theme='dark']. Used by the marketing site.
  site:
    light:
      bg: "oklch(0.985 0.003 290)"
      surface: "oklch(1 0 0)"
      surface-2: "oklch(0.965 0.005 290)"
      fg: "oklch(0.2 0.02 285)"
      muted: "oklch(0.45 0.016 285)"
      subtle: "oklch(0.53 0.014 285)"
      line: "oklch(0.915 0.007 290)"
      line-strong: "oklch(0.72 0.012 290)"
      accent: "oklch(0.49 0.22 290)"
      accent-fg: "oklch(1 0 0)"
      accent-soft: "oklch(0.95 0.03 293)"
      accent-ink: "oklch(0.46 0.2 290)"
      ok: "oklch(0.47 0.085 172)"
      ok-soft: "oklch(0.95 0.025 172)"
      brand: "oklch(0.475 0.233 288.7)"
      brand-lip: "oklch(0.379 0.181 287.8)"
      brand-ink: "oklch(1 0 0)"
      brand-spark: "oklch(0.583 0.105 177.1)"
      brand-spark-lip: "oklch(0.47 0.084 178.1)"
      brand-spark-ink: "oklch(1 0 0)"
      warn: "oklch(0.52 0.12 62)"
      warn-soft: "oklch(0.96 0.045 80)"
      bad: "oklch(0.53 0.2 25)"
      scrim: "oklch(0.2 0.02 285 / 0.18)"
      canvas-dot: "oklch(0.85 0.01 290)"
    dark:
      bg: "oklch(0.238 0.003 260)"
      surface: "oklch(0.268 0.003 260)"
      surface-2: "oklch(0.282 0.004 260)"
      fg: "oklch(0.97 0.002 260)"
      muted: "oklch(0.768 0.005 260)"
      subtle: "oklch(0.695 0.006 260)"
      line: "oklch(0.325 0.004 260)"
      line-strong: "oklch(0.49 0.005 260)"
      accent: "oklch(0.75 0.13 293)"
      accent-fg: "oklch(0.17 0.03 290)"
      accent-soft: "oklch(0.3 0.06 293)"
      accent-ink: "oklch(0.8 0.11 293)"
      ok: "oklch(0.8 0.1 172)"
      ok-soft: "oklch(0.29 0.045 172)"
      brand: "oklch(0.562 0.224 291.1)"
      brand-lip: "oklch(0.45 0.192 290.2)"
      brand-ink: "oklch(1 0 0)"
      brand-spark: "oklch(0.646 0.119 175.1)"
      brand-spark-lip: "oklch(0.504 0.091 176.7)"
      brand-spark-ink: "oklch(1 0 0)"
      warn: "oklch(0.83 0.13 80)"
      warn-soft: "oklch(0.31 0.05 75)"
      bad: "oklch(0.74 0.16 20)"
      scrim: "oklch(0.08 0.01 285 / 0.5)"
      canvas-dot: "oklch(0.3 0.012 285)"
    roles:
      bg: "Page canvas."
      surface: "Raised panels and cards."
      surface-2: "Tinted bands and neutral chips."
      fg: "Primary text."
      muted: "Secondary text."
      subtle: "Captions that may be skipped."
      line: "Hairlines."
      line-strong: "Stronger rules and the scrollbar thumb."
      accent: "The one accent: primary action and focus ring."
      accent-fg: "Text on accent."
      accent-soft: "Soft accent fill: step badges, selection, accent chips."
      accent-ink: "Accent-colored text."
      ok: "Done and approved (teal)."
      ok-soft: "Fill of ok chips."
      brand: "Logo mark only: the violet keys."
      brand-lip: "Logo mark only: the lips of the violet keys."
      brand-ink: "Logo mark only: the letters L, U and D."
      brand-spark: "Logo mark only: the teal Y key (Vy)."
      brand-spark-lip: "Logo mark only: the lip of the Y key."
      brand-spark-ink: "Logo mark only: the letter Y."
      warn: "Needs review."
      warn-soft: "Fill of warn chips."
      bad: "Error."
      scrim: "The veil behind the sample command palette of the home page."
      canvas-dot: "The dot grid of the org chart canvas."
typography:
  # --font-* of the @theme inline block of each CSS file.
  app:
    font-sans: "'Be Vietnam Pro', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    font-heading: "var(--font-sans)"
    font-mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
  site:
    font-sans: "var(--font-body), ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    font-display: "var(--font-body), ui-sans-serif, system-ui, sans-serif"
    font-mono: "var(--font-code), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
  # The faces behind them: packages/ui/src/fonts/fonts.css (app) and apps/web/src/app/fonts.ts (site, through next/font).
  faces:
    app-sans: "Be Vietnam Pro, weights 400 500 600 700, static files, latin latin-ext vietnamese"
    app-mono: "JetBrains Mono, weight range 400 700, variable files, latin latin-ext vietnamese"
    site-sans: "Be Vietnam Pro, weights 400 500 600, variable --font-body"
    site-mono: "JetBrains Mono, weights 400 500, variable --font-code"
  faceWeights:
    app-sans: "400 500 600 700"
    app-mono: "400 700"
    site-sans: "400 500 600"
    site-mono: "400 500"
  siteBodyLineHeight: "1.6"
radius:
  # --radius and the scale derived from it in packages/ui/src/styles/globals.css (the marketing site uses Tailwind's
  # default radii: rounded-md is 0.375rem).
  base: "0.375rem"
  sm: "calc(var(--radius) * 0.6)"
  md: "calc(var(--radius) * 0.8)"
  lg: "var(--radius)"
  xl: "calc(var(--radius) * 1.4)"
  2xl: "calc(var(--radius) * 1.8)"
  3xl: "calc(var(--radius) * 2.2)"
  4xl: "calc(var(--radius) * 2.6)"
layout:
  # apps/web/src/app/globals.css (.wrap, html, :focus-visible) and both files (scrollbar).
  site-content-max-width: "calc(1200px + 3rem)"
  site-gutter-phone: "1rem"
  site-gutter-640-up: "1.5rem"
  site-scroll-padding-top: "4.5rem"
  site-focus-outline: "2px solid var(--accent)"
  site-focus-outline-offset: "2px"
  scrollbar-size: "8px"
motion:
  # The ambient loop of the hero chart (site) and what prefers-reduced-motion: reduce does (both files).
  site-travel-up: "3.6s ease-in-out infinite"
  app-reduced-transition-duration: "80ms"
  site-reduced-animation-duration: "1ms"
parity:
  # Each marketing token and the app token it equals, in both themes (DESIGN.md 3.1). The exceptions are listed.
  bg: "background"
  surface: "card"
  surface-2: "secondary"
  fg: "foreground"
  muted: "muted-foreground"
  subtle: "subtle-foreground"
  line: "border"
  line-strong: "scrollbar"
  accent: "primary"
  accent-fg: "primary-foreground"
  accent-ink: "link"
  ok: "success"
  warn: "warning"
  bad: "destructive"
  brand: "brand"
  brand-lip: "brand-lip"
  brand-ink: "brand-ink"
  brand-spark: "brand-spark"
  brand-spark-lip: "brand-spark-lip"
  brand-spark-ink: "brand-spark-ink"
  exceptions: "fg"
  light-exceptions: "bg"
rules:
  # Decided in DESIGN.md prose; each value must still appear in the text (the test checks that).
  type-scale-rem:
    marketing-h1: "2.375, 3 from 640px, 3.75 from 1024px (3.5 on app pages), weight 600"
    marketing-h2: "1.75, 2.25 from 640px"
    marketing-h3: "1.125 to 1.5"
    marketing-body: "1 to 1.125"
    marketing-small: "0.875"
    app-h1: "1.25 (`PageHeader`; 1.125 on some older screens), weight 600"
    app-h2: "1 or 0.875"
    app-h3: "0.875"
    app-body: "0.875"
    app-small: "0.75"
  type-weights: "400 body, 500 UI labels, 600 headings"
  radius-px:
    controls: "6px"
    cards: "8px"
    dialogs-and-large-tiles: "12px maximum"
    chips-and-avatars: "Full round allowed"
    table-cells: "0"
  spacing-base: "4px base unit"
  spacing-scale-px: "4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 96, 128"
  breakpoints-checked-px: "360, 768, 1280, 1920px"
---

# Ludy design system and UI/UX guidelines

Version 4.7 (2026-12-16). Applies to the marketing site (`apps/web`, ludy.vn), the web app (`apps/app`) and the component package (`packages/ui`). Written for engineers, designers and coding agents. The machine-readable tokens are the block at the top of this file; the research behind each rule, with sources and measurements, is summarized in [docs/design/ui-ux-research-2026-10.vi.html](docs/design/ui-ux-research-2026-10.vi.html).

## What changed since 3.0 (2026-10-18)

- **3-tier Dark Mode surface elevation, GPU-composited motion tokens & native smooth primitives (4.7, [#9214](https://github.com/DOS/Ludy/issues/9214), Refs [#9213](https://github.com/DOS/Ludy/issues/9213)).** Updated dark elevation (`background` 0.155 -> `card` 0.19 -> `popover` 0.228; `muted` 0.218 vs `accent` 0.252) while preserving >= 3:1 `--field-border` contrast; added GPU motion and depth tokens (`--ease-out-expo`, `--dur-fast`/`--dur-med`/`--dur-spring`, `--specular-top`, `:root { interpolate-size: allow-keywords; }`, View Transitions CSS + `prefers-reduced-motion` resets); added `text-wrap: balance` on `h1..h3`, `text-wrap: pretty` on `p`, and `tabular-nums` on `TableCell`; upgraded `@ludy/ui` overlays (`renderInertWhenClosed`, `overscroll-contain`, `--specular-top`), disclosures (`Collapsible` + `DisclosureCard`), sliding indicators (`SegmentedControl`, `Tabs`), `Checkbox`, `Button` press (`ludy-tactile` + `motion-safe:active:not-aria-[haspopup]:scale-[0.97]`), `PeekSheet` / `Toaster` exits, and calm `Empty` surface with +0 KB external animation libraries.

- **Zero-bloat Motion & Modern Web Guidance standards (4.7, [#9197](https://github.com/DOS/Ludy/issues/9197), [plan](docs/plan/ui-ux-modernization.md)).** Updated §3.6 and §10 to codify Ludy's UI/UX Modernization standards (owner approved Option A1 on 2026-12-16): zero heavy JS animation libraries, GPU-compositor-only motion (`transform`, `translate`, `scale`, `opacity`), inline `linear()` spring easing with `ease-out` fallback, `@starting-style` + `transition-behavior: allow-discrete` + `overlay` for top-layer overlays, per-rule `prefers-reduced-motion` (retiring global `0.01ms`/`1ms` hacks in Packages 1 and 4 while keeping essential spinners turning), progressive browser fallback policy, and mandatory `pnpx modern-web-guidance@latest search` / `retrieve` before UI changes.

- **World-class SaaS visual rhythm, layout primitives, copy budgets, and CI ratchets (4.6, [#7771](https://github.com/DOS/Ludy/issues/7771)).** Added §4.7 codifying the Linear/Notion/Attio/Stripe/Rippling/Documenso visual rhythm (`PageCanvas`, `EntityHeaderBar`, `AppSidebarTree`, `InfoPopover`, `StatStrip`, `FilterBar`, `CopyField`, `DisclosureCard`), strict inline copy budgets (`<= 75 char` 1-line subtitle, `<= 140 char` inline strings, deep rules in `InfoPopover`), zero-allowlist ban on leaked issue IDs and dev jargon, and two fast CI ratchets (`tools/ci/ui-primitives-ratchet.mjs` and `tools/ci/i18n-copy-ratchet.mjs`) wired into `pnpm lint`.

- **Unified Global Top Bar, stable rail, 2-column Notifications, and customizable Global Home (4.5, [#4923](https://github.com/DOS/Ludy/issues/4923), [plan](docs/plan/ui-shell-top-bar-and-home.md)).** Rewrote §3.8 around a persistent HubSpot-style `48px` Global Top Bar across every authenticated org screen (Logo, `[` sidebar toggle, `⌘K` search, **Vy** trigger, universal quick-create `+` including `Tải chứng từ lên`, Notifications bell, Settings gear, compact AI budget meter, and `AccountPopover`), fixed `md:py-3` padding on the `64px` primary app rail (fixing the `8px` vertical icon jump and missing Home `<Logo />`), a Clarify-style 2-column Notifications master-detail view (`>= lg`), and a DB-persisted Role x Enabled-App customizable Global Home (`/$slug/overview`); added matching anti-patterns in §10 and marked pre-4.5 rail-only chrome placement as superseded.

- **Shell chrome, `SegmentedControl`, and AI coworker governance (4.4, [#4500](https://github.com/DOS/Ludy/issues/4500), [#4502](https://github.com/DOS/Ludy/issues/4502)).** Added §3.8 (collapsible no-app rail, bottom `AccountPopover`, and `OrgMenu` placement), §4.6 (`SegmentedControl`, `<NativeSelect>` ban on chrome/view toggles, and the `theme-runtime.ts` DOM/storage sync invariant), §5.6 (unified AI coworker attribution and `ProposalSurface` framing), and §10 chrome anti-patterns.

- **AI coworkers** (4.2, [#2409](https://github.com/DOS/Ludy/issues/2409), [#2440](https://github.com/DOS/Ludy/issues/2440), owner decisions 2026-11-02 and 2026-11-03, logged on [#1210](https://github.com/DOS/Ludy/issues/1210)): the AI is a coworker, never an "assistant"; a general manager coordinates across every app and each area has its own coworker, with a default name an org can rename. Section 1.1 has the roster and the rule; the home agents section follows it. The names live in two constants only (`apps/web/src/content/roster.ts`, `packages/kernel-contract/src/coworkers.ts`), keyed by what each coworker covers, so a rename is a one-line change in each. **Ludy Engage** (`engage`) hosts the `social` ("Hộp thư & Bài đăng" / "Inbox & Posts"), `crm`, and `ads` modules (shell label "Engage"); code identifiers keep `social`.
- **Names and logo.** Ludy is the suite and Vy the AI general manager (2026-10-28, [#1682](https://github.com/DOS/Ludy/issues/1682)); the logo is four violet keys that spell L, U, D and Y, the Y key teal (2026-11-01, [#2200](https://github.com/DOS/Ludy/issues/2200), [#2293](https://github.com/DOS/Ludy/issues/2293)). Section 1.1 and 1.2 say what is current; the Crove ring mark and the three-tile mark with a spark (Ô tia, [#2052](https://github.com/DOS/Ludy/issues/2052)) are gone.
- **AI-first for OPC and SME** (4.1, owner decision 2026-11-02). Section 1 says how AI belongs in each core feature: Vy proposes in place, and a person approves, in batches where possible. The reference study of the leading AI products is in [docs/research/ai-first-reference-study.md](docs/research/ai-first-reference-study.md).
- **What Ludy is.** Section 1 describes the six apps as they are today (Ludy Cộng tác, Ludy Tài chính, Ludy Engage, Ludy Nhân sự, Ludy eSign, Ludy AI, plus Vy) and the focus on one-person companies and SMEs first (owner decision, 2026-10-31).
- **One URL per page in both languages** ([#2360](https://github.com/DOS/Ludy/issues/2360)): the language comes from a cookie or the browser, the toggle keeps the path, old `/en` links redirect (6.5, 6.4, 8).
- **App pages on ludy.vn.** Section 6.4 is new: the shared app page template, the `APP_PAGES` registry, the routes of each app in both languages, the call-to-action line for apps that are not on Ludy Cloud yet, and the rule that a claim needs a merged PR behind it ([#2280](https://github.com/DOS/Ludy/issues/2280), [#2281](https://github.com/DOS/Ludy/issues/2281), [#2282](https://github.com/DOS/Ludy/issues/2282)). Section 6.1 is the home page as it is now.
- **Rules added piecemeal are now in their places:** form field borders reach 3:1 ([#2114](https://github.com/DOS/Ludy/issues/2114), 3.1 and 7), every screen has a title, a skip link and a focus move on navigation ([#2115](https://github.com/DOS/Ludy/issues/2115), 7), `<Button loading>` ([#2116](https://github.com/DOS/Ludy/issues/2116), 4.1), reduced motion in the app's base layer ([#1605](https://github.com/DOS/Ludy/issues/1605), 3.6).
- **Token block.** All colors per theme with their role, font families and weights, the radius scale, layout and motion values are in the front matter, taken from the two CSS files and held to them by `tools/test/design-tokens.test.ts`.
- **Code follows it** ([#2351](https://github.com/DOS/Ludy/issues/2351)): the loading Button's spinner keeps turning under reduced motion, no floating element or deal card combines a border or ring with a wide shadow, lucide icons draw at stroke 1.5 from one default, and the Ludy Kế toán page's call to action reads like the other app pages.
- **Corrected.** The type scale and the motion durations are what the code ships (the v3 scale and the 120, 200 and 320ms values with their curves are dropped; the owner has seen and accepted the shipped sizes). The sample confidence line of 5.1 now says what the app says (a learned rule), not a counter it does not have. The marketing site's tokens equal the app's except the primary text color (3.1); the marketing site loads three Be Vietnam Pro weights, the app four (3.2); the domains and the repository have moved (1.1); the app shell has an app switcher with a short menu per app (3.4, 9); the sidebar, scrollbar, image and post-label tokens are in the roles table (3.1).

## Decision records

The owner's picks and the product owner's rulings, kept with their dates. A later decision replaces an earlier one only where it says so.

| Date | Decision | Where |
| :--- | :--- | :--- |
| 2026-10-18 | Visual direction, from the [mockups](docs/design/mockups/): the frame of mockup B (the product UI is the hero, keyboard-first, graphite neutrals), the agents section of E, the phone section of D, the ledger of A. Radius 6px for controls (the v2 look was too round). | the line under this table, 3.3 |
| 2026-10-19 | Option C (paper invoice, seal and routing slip) dropped. Per element from one page: the hero of E (headline centered on top, the live org chart at full width under it), the how-it-works pipeline of E (four stages of equal height, each with a small piece of the app), the module grid of E (each module with its people and agents). | 6.1 |
| 2026-10-19 | Light is the default theme everywhere; the app lets each user pick light, dark or system. | 3.1 |
| 2026-10-19 | Be Vietnam Pro for headings, body and UI; JetBrains Mono for amounts and codes. | 3.2 |
| 2026-10-28 | The product is Ludy, the AI is Vy ([#1682](https://github.com/DOS/Ludy/issues/1682), [#1683](https://github.com/DOS/Ludy/issues/1683)). | 1.1 |
| 2026-10-30 | The landing page is served on ludy.vn (canonical) and ludy.so, the hosted app on app.ludy.vn (ADR-0027). | 1.1, 6 |
| 2026-10-31 | One-person companies and SMEs first; enterprise models wait. | 1 |
| 2026-11-02 | AI-first for OPC and SME: core SME features first, each with AI built into its workflow (Vy proposes in place, a person approves, in batches where possible). | 1 |
| 2026-11-02 | The AI is a coworker, never an "assistant". One coworker per area, default names an org can rename: Vy, the general manager across every app and Ludy Notes; Ly, Ludy Kế toán; Dy, Ludy Engage's Inbox and its customers and sales (the folded-in CRM); Uy, Ludy Engage's marketing (publishing and Ads); Hy is reserved and shown nowhere. The Social app is named Ludy Engage (shell label "Engage") in both languages ([#2409](https://github.com/DOS/Ludy/issues/2409), [#2410](https://github.com/DOS/Ludy/issues/2410)). On 2026-11-03 the owner folded Ludy CRM into Ludy Engage (one app, sidebar groups Hộp thư, Khách hàng & Bán hàng, Marketing, Báo cáo; the app change is [#2435](https://github.com/DOS/Ludy/issues/2435)); the site's roster follows in [#2440](https://github.com/DOS/Ludy/issues/2440) part 1, and its CRM page in part 2 once the app ships. | 1.1 |
| 2026-11-10 | Vy is both a coworker and an assistant ("Vy là đồng nghiệp và trợ lý luôn"): Vy alone may be called "trợ lý"; the other coworkers are never called assistants; the permission label stays "Làm việc với Vy". | 1.1 |
| 2026-11-03 | ludy.vn presents Ludy Engage as one app page (Inbox, Customers & Sales, Marketing, Reports) in place of the Ludy CRM page; `/crm` and `/en/crm` redirect to it for good ([#2440](https://github.com/DOS/Ludy/issues/2440), after [#2435](https://github.com/DOS/Ludy/issues/2435)). | 1.1, 6.4 |
| 2026-11-14 | Owner decision ([#3225](https://github.com/DOS/Ludy/issues/3225)): the app shell is regrouped into five apps in this order, each shown only when its module runs: **Cộng tác** (the team's tasks, notes, "Việc của tôi" and meetings), **Tài chính** (the accounting, grouped Chứng từ, Bán hàng, Mua hàng and Sổ sách & Thuế), **Engage** (the CRM, the inbox, marketing and reports, unchanged), **Nhân sự** and **Ludy AI** (the team's chart, its budgets and use, and the connections of other AI tools). The overview is the first entry of the switcher and the screen an org opens on; the bell is the work notifications; Settings is at the foot. "Chờ duyệt" is the first tab of Tài chính > Chứng từ, beside "Tất cả chứng từ"; other screens that were menu items of their own (Nhắc thu nợ, Sàn, the portal reconciliation, the payroll's bank templates, the campaigns) are tabs of the item they belong to, and keep their addresses. No two menu items share a label, and Ctrl K finds every screen, Cuộc họp, Sàn and Hộ kinh doanh included. No new AI behavior: each coworker stays in its own app's copy (Ly in Tài chính and Nhân sự, Dy and Uy in Engage, Vy across the apps), and Ludy AI only holds the team's settings. ludy.vn's app pages are not part of this change. | 1, 1.1, 3.4 |
| 2026-11-01 | The logo is four keys that spell L, U, D and Y. Interim: the owner is still choosing among the round-2 options of the logo canvas. | 1.2 |
| 2026-11-01 | Frontend PO ruling on the app pages: the call to action for an app not on Ludy Cloud yet says it is in the self-hosted edition and that Ludy Cloud is coming soon, with no plan, tier or price; no unbuilt feature is named (Ludy CRM and Ludy Notes use the exact line of 6.4, Ludy Kế toán says the same in its own words). | 6.4 |
| 2026-11-02 | Frontend PO ruling ([#2351](https://github.com/DOS/Ludy/issues/2351)): all three app pages use that line, with the app's own name; Ludy Kế toán's page changed to match. | 6.4 |
| 2026-11-02 | Owner request ([#2360](https://github.com/DOS/Ludy/issues/2360)): switching the language does not add `/en` or any slug to the address; one URL per page, language by cookie and browser. English is no longer indexed as separate URLs. | 6.5, 8 |
| decision D5 | Social is not paused: the owner answered "no for Social" on 2026-10-17 (backlog review, D5) and confirmed on 2026-11-08 that no pause was ever decided. The 2026-11-01 "Mở lại, làm FB + Zalo" ([#236](https://github.com/DOS/Ludy/issues/236)) set the order of work (the Facebook Page and Zalo OA channels first), not a reopening. | 4.1 |
| 2026-11-17 | Settings "Ứng dụng" ([#3312](https://github.com/DOS/Ludy/issues/3312), [ADR-0053](docs/adr/0053-per-org-app-enablement.md)): one switch per app the build ships, every app on with no setup, in a card of Settings that every member sees and only an owner or admin can change. An app that is off shows why ("Đã tắt", or "Chưa có trong gói" with no working switch); turning one off asks first, says that the data stays and what pauses (connections, public pages), and an app that is busy (an open recording) answers with its own message. The menus, the screens and every app-dependent part of a screen follow the org's own apps, not the deployment's list; an off app's screen opened by address goes to the overview. No AI takes part in this screen: every change is a person's, and Vy only stops mentioning an app that is off. | 1, 3.4 |
| 2026-11-18 | Owner decision ([#3796](https://github.com/DOS/Ludy/issues/3796)): standardize the four-tier naming hierarchy across code, contracts and UI: **Suite** (Ludy), **App / Ứng dụng** (`teamwork`, `finance`, `engage`, `hr`, `sign`, `ai`), **Feature Group / Nhóm tính năng** (sidebar groups inside an App), and **Module / Phân hệ** (`kernel`, `finance`, `social`, `ads`, `crm`, `notes`, `hr`, `meetings`, `projects`, `sign`). Settings **Ứng dụng & Phân hệ** groups toggleable modules under their parent App and uses unified `modules.*` labels (`social` displays as "Hộp thư & Bài đăng" / "Inbox & Posts", never "Social"). | 1.1, 3.4 |
| 2026-11-23 | Owner decisions ([#4500](https://github.com/DOS/Ludy/issues/4500), [#4502](https://github.com/DOS/Ludy/issues/4502), logged on [#1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7103259234)): move `OrgMenu` into the bottom `AccountPopover`, replace `<details>` and `<NativeSelect>` chrome toggles with `SegmentedControl` (icon Theme toggle and `VI`/`EN` Language toggle), collapse the empty `224px` secondary panel on `app === null` routes (with `[` rail collapse), unify AI coworker attribution and `ProposalSurface` framing, and enforce shell-chrome anti-patterns. | 3.8, 4.6, 5.6, 10 |
| 2026-11-25 | Owner decisions ([#4923](https://github.com/DOS/Ludy/issues/4923), [plan](docs/plan/ui-shell-top-bar-and-home.md)): adopt a HubSpot-style `48px` Global Top Bar across every authenticated org screen, a fixed-padding (`md:py-3`) `64px` primary app rail plus contextual `224px` app/Settings submenu, a Clarify-style 2-column Notifications master-detail view (`>= lg`), and a DB-persisted Role x Enabled-App customizable Global Home (`Tổng quan`). Supersedes v4.4 rail-only `<Logo />` hiding and footer `AccountPopover`/utility column placement in §3.8. | 3.4, 3.8, 10 |
| 2026-12-06 | Owner decisions (Projects & Notes PO chat, logged on [#1210](https://github.com/DOS/Ludy/issues/1210)): standardize a collapsible **nested submenu tree** across all applicable apps in the `224px` secondary sidebar so every submenu renders directly underneath its own parent menu item (indented with a vertical guide and chevron, never detached below sibling items); adopt a 1-line Tabbed Navigation header with count badge on the active tab (plus optional per-user `Customize navigation` switch to Accordion sidebar) for multi-view entities such as Projects; and allow opt-in full-bleed workspaces (`max-w-none`) for dense Kanban boards, multi-column task tables, timelines, and 3-pane editors. | 3.4, 3.8 |
| 2026-12-06 | Owner decision ([#6747](https://github.com/DOS/Ludy/issues/6747), PO popup): the AI surfaces of Ads and Social show which coworker made the content, through the shared `<CoworkerAttribution>` header, as every other non-inbox AI surface does. | 5.6 |
| 2026-12-12 | Owner decisions ([#1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7654122487), [#1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7654136010), popup A1): **Vy** (`gm`) is the ONLY user-facing conversational Q&A and task-dispatch interface across all Ludy apps (users ask Vy and can delegate tasks to Vy, who coordinates and dispatches work to hired operational coworkers when the org hires that add-on agent). App coworkers (`Ly`, `Uy`, `Dy`, `My`, `Ty`) are hired monthly operational workers, never chatbots: no app may add `"Hỏi Ly"`, `"Hỏi Uy"`, `"Hỏi Dy"` buttons, separate coworker chat drawers, or coworker chat switchers; operational coworkers do autonomous domain work and surface results and proposals in domain screens and the approval queue. | 1, 1.1, 5.6, 10 |
| 2026-12-14 | Owner decision ([#8777](https://github.com/DOS/Ludy/issues/8777)): split `engage` into two top-level Apps matching the 1-to-1 AI coworker model: **CRM** (`crm`, coworker Dy: multichannel Inbox `social/inbox`, Contacts & Companies, Deals & Quotes, Bookings) and **Marketing** (`marketing`, coworker Uy: Social publishing/calendar/bio/feeds, Ads, Email Marketing, Marketing Reports). Seven Apps in switcher order: `teamwork`, `finance`, `crm`, `marketing`, `hr`, `sign`, `ai`. Technical `MODULE_IDS` (`social`, `crm`, `ads`, `email`) and existing routes stay unchanged with zero DB migration. | 1, 1.1, 3.4 |
| 2026-12-16 | Owner decision ([#9197](https://github.com/DOS/Ludy/issues/9197), [plan](docs/plan/ui-ux-modernization.md)): adopt the four-package zero-bloat UI/UX Modernization standard (Option A1): native CSS `linear()` physics easing, `@starting-style` top-layer transitions, progressive View Transitions, `content-visibility: auto`, Vietnamese IME Enter-submit safety, Optimistic UI with rollback, pure-CSS scroll reveals on `ludy.vn`, per-rule `prefers-reduced-motion`, and mandatory `pnpx modern-web-guidance@latest` lookup before UI changes. | 3.6, 10 |
| 2026-12-16 | Wave 22 UI craft ([#9214](https://github.com/DOS/Ludy/issues/9214), Refs [#9213](https://github.com/DOS/Ludy/issues/9213)): adopt 3-tier OKLCH dark surface elevation (`background` 0.155 -> `card` 0.19 -> `popover` 0.228; `muted` 0.218 vs `accent` 0.252) and pure native GPU-composited motion (`--ease-out-expo`, inline `linear()` springs, `--dur-fast/med/spring`, `--specular-top`, `interpolate-size: allow-keywords`, View Transitions CSS, `text-wrap: balance/pretty`, `tabular-nums` in `TableCell`) across `@ludy/ui` with +0 KB external animation dependencies. | 3.1, 3.5, 3.6, 4.1, 4.5, 4.7 |
| 2026-12-22 | Owner decision ([#11755](https://github.com/DOS/Ludy/issues/11755), CRM PO popup A1+A2): the collapsed app rail widens from `48px` to `72px` and shows each app's short name under its icon; the Collapse button is left-aligned with a visible label. Labels use the 12px type floor. | 3.8 |
| 2026-12-23 | App names ([#11989](https://github.com/DOS/Ludy/issues/11989)): the app rail shows the same English product names in Vietnamese and English (`Vy`, `Messenger`, `Teamwork`, `Finance`, `CRM`, `Marketing`, `HRM`, `eSign`, `Analytics`, `Ludy AI`). Settings > Ứng dụng and the notification filter use the same names; the copy inside screens stays Vietnamese. | 1.1, 3.8 |
| 2026-12-28 | Owner decisions ([#13378](https://github.com/DOS/Ludy/issues/13378), [#13379](https://github.com/DOS/Ludy/issues/13379), Platform PO popup A1+A2): refine the 2026-12-12 rule for **Ludy Chat (`Messenger`)** while keeping domain apps clean. Domain apps still NEVER add separate `"Hỏi Ly"`, `"Hỏi Uy"`, `"Hỏi Dy"` buttons, separate coworker chat drawers, or coworker chat switchers; Vy (`gm`) remains the single top-level conversational assistant and cross-app coordinator. Inside Ludy Chat (`Messenger`), because hired operational coworkers (`Ly`, `Uy`, `Dy`) are real org-chart team members, users can directly `@mention` any human teammate or any AI coworker (`@Vy`, `@Ly`, `@Uy`, `@Dy`) from a single unified `@mention` picker for fast task dispatch. Strict anti-spam and safety guardrails: AI coworkers NEVER self-interject or broadcast uninvited messages in channels; they ONLY reply when explicitly `@mentioned` by a user, replying cleanly inside the message thread (R0/R1 internal actions auto-run with trace; R2/R3 money, external-send, or spend actions post inline Proposal Approval Cards for 1-click human approval; unhired or disabled add-on coworkers reply cleanly without spending tokens). Also approved building a 6-section AI Coworker Profile and Company Playbooks/SOP ([#13379](https://github.com/DOS/Ludy/issues/13379)) for `Vy`, `Ly`, `Uy`, `Dy`. | 1.1, 10 |

The visual direction in one line: the brand violet is the single, restrained accent, and teal marks done and approved states (`ok` on the marketing site, `success` in `packages/ui`); controls use a 6px radius; the marketing site implements it in `apps/web` (tokens in `apps/web/src/app/globals.css`) and the web app's `packages/ui` tokens use the same values (3.1), with the `proposal` token for AI proposals nobody has approved yet.

---

## 1. What we are designing

Ludy is an open-source, AI-native Business OS for one-person companies, solo founders and SMEs, Vietnam first. The first job it does well: purchase invoices come in, Ludy reads and checks them, proposes a TT133 journal entry, and a person approves it. The apps share one kernel, one approval model and one audit log:

- **Ludy Tài chính** (Finance, also **Ludy Kế toán** in accounting contexts; module `finance`): the AI Inbox, TT133 books, VAT and the tax calendar, vouchers, fixed assets, bank statements, exports. The core app, and the one the product leads with.
- **Ludy Cộng tác** (Teamwork; modules `notes`, `projects`, `meetings`, plus kernel My work & Team tasks): My work, Team tasks, Projects, Notes linked to records, and Meetings (recordings, transcripts and summaries) in one App. Notes also appear as **Ludy Notes** in product capability copy.
- **Ludy CRM** (App `crm`, coworker Dy; `crm` module plus multichannel Inbox `social/inbox` from `social`): customer 1-to-1 work with two feature groups: Inbox of customer conversations (`inbox`: Hội thoại) and CRM (`crm`: contacts & companies shared with Tài chính, deals & quotes on a pipeline board, public booking page and calendar).
- **Ludy Marketing** (App `marketing`, coworker Uy; modules `social`, `ads`, `email`): 1-to-many market outreach with two feature groups: Marketing (`marketing`: Social publishing/calendar/bio/feeds, Ads, Email) and Reports (`reports`: Báo cáo with a tab per enabled area). Social module work is not paused (decision D5: the owner answered no, 2026-10-17).
- **Ludy Nhân sự** (HR; module `hr`) and **Ludy eSign** (eSign; module `sign`): employee records, payroll, declarations and recruiting in Nhân sự (owners and admins); PDF signing envelopes, templates and offline verification in eSign.
- **The AI coworkers** work inside these apps (and **Ludy AI** (`ai`) holds the org chart, budgets and connected AI apps): they read, propose, suggest and draft, and a person approves. A general manager (Vy) coordinates across every app; each app has its own coworker (1.1).

The shell's switcher lists the overview first, then seven apps in switcher order (`APP_IDS` in `packages/kernel-contract/src/apps.ts`, [#3796](https://github.com/DOS/Ludy/issues/3796), [#8777](https://github.com/DOS/Ludy/issues/8777)), each shown when at least one of its modules runs: **Cộng tác / Teamwork** (`teamwork`: Việc, with Của tôi and Cả nhóm as tabs, Dự án, Ghi chú, Cuộc họp), **Tài chính / Finance** (`finance`: overview, Chứng từ with "Chờ duyệt" as its first tab and the vouchers as its third, Bán hàng with the customers and payment reminders as tabs, Mua hàng, Ngân hàng, Thuế, and Hàng hóa and Sổ sách (Bút toán, Sổ sách, Tài sản as tabs) under Thêm), **CRM** (`crm`: Hộp thư with Hội thoại, and CRM with Liên hệ, Deals, Lịch hẹn), **Marketing** (`marketing`: Marketing with Bài đăng, Quảng cáo, Email, and Báo cáo with a tab for each area), **Nhân sự / HR** (`hr`, owners and admins), **eSign** (`sign`), and **Ludy AI** (`ai`: the AI team, AI budgets and the connections of other AI tools). The work notifications are the bell and Settings is at the foot of the switcher. The overview is where an organization opens.

The people using it:

- **Owners of one-person companies, small companies and shops.** Not accountants. Often on a phone. They need to know what needs them today and to trust what the system did.
- **Accountants and bookkeepers** (in-house or at a service firm). Daily, heavy use, keyboard-first, many organizations. They need density, exact numbers and fast review.
- **Technical founders** who self-host. They need to see that it runs with `docker compose up` and that the code is open.

OPC and SME needs come first (owner decision, 2026-10-31): a feature for an enterprise model, many entities of one group or a large team waits until the core is solid.

AI-first for OPC and SME (owner decision, 2026-11-02). The features an SME needs every day come first, and AI is part of each of them from the start, not a chat window added later:

- Vy does the routine work inside the screen where it happens: it reads, sorts, matches, drafts and proposes.
- The person reviews and approves, in batches where possible. Rules learned from corrections and limits the owner sets keep that review short.
- AI output stays tainted (principle 2, AGENTS.md): deterministic checks decide, and a person approves anything that posts money, sends a message or spends.

The reference study [docs/research/ai-first-reference-study.md](docs/research/ai-first-reference-study.md) collects what the leading AI products do.

### 1.1 Names

The owner renamed the product on 2026-10-28 ([#1682](https://github.com/DOS/Ludy/issues/1682)); what users see follows it ([#1683](https://github.com/DOS/Ludy/issues/1683)).

- **Ludy** is the suite, the Business OS. It is the default of `BRAND_NAME`; a deployment that sets its own name shows that name everywhere instead, and no screen names both.
- **The AI is a coworker; Vy is the single top-level Q&A assistant and cross-app coordinator, with unified `@mention` in Ludy Chat** (owner decisions 2026-11-02 and 2026-11-03, [#2409](https://github.com/DOS/Ludy/issues/2409), [#2440](https://github.com/DOS/Ludy/issues/2440); 2026-11-10: "Vy là đồng nghiệp và trợ lý luôn"; 2026-12-12: [#1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7654122487), [#1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7654136010); 2026-12-28: [#13378](https://github.com/DOS/Ludy/issues/13378), [#13379](https://github.com/DOS/Ludy/issues/13379)). Vy (`gm`) alone may be called an assistant ("trợ lý") as well as a coworker, and Vy remains the single top-level conversational Q&A and cross-app task-dispatch interface across all domain apps: users ask Vy any question and can delegate tasks to Vy to coordinate and dispatch to hired operational coworkers when the org hires them. App coworkers (`Ly`, `Dy`, `Uy`, `My`, `Ty`, and reserved `Hy`) are hired monthly operational workers, never called assistants and never chatbots: no domain app screen may add `"Hỏi Ly"`, `"Hỏi Uy"`, `"Hỏi Dy"`, separate coworker chat drawers, or coworker chat switchers. Operational coworkers perform autonomous domain work and surface results and proposals in domain screens and the approval queue. Inside **Ludy Chat (`Messenger`)**, because hired operational coworkers (`Ly`, `Uy`, `Dy`) are real org-chart team members, users can directly `@mention` any human teammate or any AI coworker (`@Vy`, `@Ly`, `@Uy`, `@Dy`) from a single unified `@mention` picker for fast task dispatch. Strict anti-spam and safety guardrails apply: AI coworkers NEVER self-interject or broadcast uninvited messages in channels; they ONLY reply when explicitly `@mentioned` by a user, replying cleanly inside the message thread (R0/R1 internal actions auto-run with trace; R2/R3 money, external-send, or spend actions post inline Proposal Approval Cards for 1-click human approval; unhired or disabled add-on coworkers reply cleanly without spending tokens). Each AI coworker (`Vy`, `Ly`, `Uy`, `Dy`) also has a 6-section AI Coworker Profile and Company Playbooks/SOP ([#13379](https://github.com/DOS/Ludy/issues/13379)). The permission label stays "Làm việc với Vy" / "Work with Vy" (owner, 2026-11-10). The roster has one coworker per area, keyed by what it covers and never written into copy: **gm**, the general manager (tổng quản) across every app and Ludy Notes, Vy; **finance**, Ludy Kế toán, Ly; **sales**, Ludy Engage's Inbox and its customers and sales (the folded-in CRM), Dy; **marketing**, Ludy Engage's marketing (publishing and Ads), Uy; **system**, reserved and shown nowhere, Hy. An org can rename a coworker; these are the defaults. The site reads the names from `apps/web/src/content/roster.ts` and the app from placeholders (`{gm}`, `{finance}`, `{sales}`, `{marketing}`, `{system}`) filled from `packages/kernel-contract/src/coworkers.ts` (`apps/app/src/i18n/brand.ts`, [#2410](https://github.com/DOS/Ludy/issues/2410)), so a rename is one line. Copy names the coworker wherever it is the one acting, in its own area, and names the general manager for work that spans apps. The first mention on a screen says what the coworker is ("the AI CFO", "giám đốc tài chính AI"). A coworker is named for work that ships (6.2): one with no shipped work yet is not listed on the site, and Ludy Notes has no coworker of its own. The app shell regroup of 2026-11-14 ([#3225](https://github.com/DOS/Ludy/issues/3225)) changes none of this: the roster keys stay, each coworker is named in its own app's copy, Nhân sự has no key of its own and its default is written down as Ly, and Ludy AI is the team's settings, not a coworker.
- "AI" stays where it labels the technology rather than the coworker: the badges and marks on AI-written content, the kill switch, AI budgets, a server's AI configuration, the "AI agent" label every agent in the org chart carries, and platform labels such as TikTok's AI-generated content.
- Products and landing-page Apps are named "Ludy" and the App area: **Ludy Teamwork** / **Ludy Cộng tác**, **Ludy Finance** / **Ludy Tài chính** (also **Ludy Kế toán** / **Ludy Accounting** in accounting copy), **Ludy Engage**, **Ludy HR** / **Ludy Nhân sự**, **Ludy eSign**, and **Ludy AI** (plus **Ludy Notes** when naming the notes capability). App messages write the brand as a placeholder, so a deployment's own name carries over. The short label under an app's icon in the app rail is the English product name alone, in every language: `Messenger`, `Teamwork`, `Finance`, `CRM`, `Marketing`, `HRM`, `eSign`, `Analytics`, `Ludy AI` ([#11989](https://github.com/DOS/Ludy/issues/11989)); the full `Ludy ...` names keep each language's own words.
- **Ludy Cloud** is the hosted edition, not live yet; copy says "coming soon" and promises nothing more (6.4). DOS-only services belong to the private cloud layer (ADR-0027), never to this repository's copy.
- Domains: ludy.vn (canonical) and ludy.so for the landing page, app.ludy.vn for the hosted app (2026-10-30, ADR-0027). The repository is `DOS/Ludy`. Workspace packages use `@ludy/*`, and internal identifiers (`ludy_*`, `LUDY_*`, compose services and images) migrated from `crove` in [#1682](https://github.com/DOS/Ludy/issues/1682); users never see them.
- **Four-tier naming hierarchy** (`packages/kernel-contract/src/apps.ts`, [#3796](https://github.com/DOS/Ludy/issues/3796)):
  1. **Suite**: **Ludy** (internal code name `ludy`, migrated from `crove` in [#1682](https://github.com/DOS/Ludy/issues/1682)).
  2. **App (Ứng dụng)**: top-level workspaces in the app switcher and on `ludy.vn`: **Cộng tác / Teamwork** (`teamwork`), **Tài chính / Finance** (`finance`), **CRM** (`crm`), **Marketing** (`marketing`), **Nhân sự / HR** (`hr`), **eSign** (`sign`), and **Ludy AI** (`ai`).
  3. **Feature Group (Nhóm tính năng)**: sidebar navigation sections inside an App (for example `Hộp thư` and `CRM` inside CRM; `Marketing` and `Báo cáo` inside Marketing; Tài chính has one group of job-named items: `Bán hàng`, `Mua hàng`, `Ngân hàng`, `Thuế`, and `Hàng hóa` and `Sổ sách` under `Thêm`, lean nav F2 [#4792](https://github.com/DOS/Ludy/issues/4792)). Feature Groups organize screens inside an App and are not toggled independently.
  4. **Module (Phân hệ)**: independently deployed (`LUDY_MODULES`) and per-org toggleable packages (`ModuleId`), each mapped to one primary App in `MODULE_CATALOG`: `notes`, `projects`, `meetings` -> `teamwork`; `finance` -> `finance`; `crm` -> `crm`; `social` ("Hộp thư & Bài đăng" / "Inbox & Posts"), `ads`, `email` -> `marketing`; `hr` -> `hr`; `sign` -> `sign`; `kernel` (`null`, always on). User-facing UI never calls a module "Social" as an app name, and never exposes raw module slugs for any canonical `ModuleId` (unrecognized legacy or custom wire identifiers fall back to their raw value).

### 1.2 Logo

The mark is interim: the owner is still choosing among the round-2 options of the logo canvas. Since 2026-11-01 ([#2293](https://github.com/DOS/Ludy/issues/2293)) it is four violet rounded keycaps in a 2 by 2 grid that spell L, U, D and Y in capitals, the Y key teal. The teal key is Vy, the AI general manager. The brand name stays "Ludy"; capitals are for the keys only, and the Y is not a Vietnamese Ý, since the brand is meant for markets abroad too. It replaces the same keys with an accented lowercase y ([#2200](https://github.com/DOS/Ludy/issues/2200)), and before that three tiles in an L with a spark ([#2052](https://github.com/DOS/Ludy/issues/2052)).

- Files: `apps/web/public/brand/` holds the mark and the wordmark (the mark and "Ludy" in Be Vietnam Pro SemiBold, as outlines, the y in teal), each in a light and a dark version, the 16 and 32 px favicons, the 512 px app icon and the Apple touch icon. `favicon.svg` (landing page and app) draws the four keys without letters and switches to the dark colors when the browser is dark. The app's install icons are `apps/app/public/assets/icon-*.png`. The social preview is drawn from the dark mark by `apps/web/src/components/og-image.tsx`.
- Colors: the three violet keys take `brand` (#612BD3, dark #7C4DEB) and their lips `brand-lip` (#44209A, dark #5A33B5); the Y key takes `brand-spark` (#0F8F7A, dark #13A58A) and its lip `brand-spark-lip` (#0A6A5B, dark #0B7563). The letters L, U and D are `brand-ink` and the Y is `brand-spark-ink`, white in both themes; the dark theme's teal is deep enough for white to reach 3.1:1 (white on #0F8F7A is 4:1). The six tokens are for the mark only, never for UI.
- Use: always the whole mark, never a key alone, never recolored, rotated or with a face added. At least a quarter of its width of clear space around it. It carries its letters from 20 px up (the footer of the landing page is its smallest place); the 16 and 32 px favicons, which a tab shows at 16 px, drop the letters and keep the four keys, the teal one at the lower right, so a tab still shows a violet grid with one teal key. The wordmark file sets its y in the teal of the Y key; live text beside the mark (the header, the footer, the social preview, the app) stays one color.
- Geometry, to redraw a size by hand: one 92 unit grid, four keys 43 wide and 39 tall with a corner radius of 11, each with a lip of 4 (the same shape 4 lower, in the lip color), and a gap of 6 between keys and between a lip and the next row: L at (0, 0), U at (49, 0), D at (0, 49), Y at (49, 49). The letters are round-capped strokes 7 wide, centred on each face and 22.8 high (11.4 above and below its centre); the Y's arms run from the top corners of a box 17.1 wide and meet 0.6 below the centre, where the stem goes down. The install icons are the mark on a white rounded square (mark at 60% of the width, corner radius 22%); the maskable icon is the mark at 53% of the width on a square white ground, inside Android's safe zone. The favicons are drawn on their own pixel grids so the keys stay apart: 16 px with keys 7 by 6, a lip of 1 and a gap of 2, and 32 px with keys 14 by 12, a lip of 2 and a gap of 4, both without letters. The wordmark is "Ludy" in Be Vietnam Pro SemiBold (600, the heading weight of section 3.2, the same as the live text beside the mark in the header, the footer, the social preview and the app), outlined with the font's cap height at 60 units on a baseline at 76, with its origin at x = 116 (the mark's width and a gap of 24), kerning on and letter spacing of -0.02 em, in a box as wide as the text's advance rounded up (311), and as high as the mark, with the y as a path of its own in the teal of the Y key.
- The PNG files are icons linked from `<head>` or the install manifest, not page content, so the rule that raster images are AVIF or WebP (section 6) does not apply to them.
- Similar marks: only a rough web look was done (three searches), not a trademark search. It found no logo of letter keys in a 2 by 2 grid and no product named Ludy with a logo, and these near misses for the lawyer: a 2 by 2 grid of squares is the shape of Microsoft's logo and of letter-tile word games such as Wordle, and a white letter on a colored rounded square is the style of the Y Combinator mark. The trademark search for the mark, with the names Ludy and Vy, is the lawyer's, in [#63](https://github.com/DOS/Ludy/issues/63).

## 2. Principles

1. **Show the product working.** Every important claim on the marketing site is backed by a visualization of the real product with real-looking Vietnamese data (an invoice, its checks, the journal entry it becomes). Text explains what the picture cannot. A section that is only an icon, a heading and two sentences is not finished.
2. **A proposal looks like a proposal.** AI output is tainted until a person approves it. Proposed data is visually distinct from posted data everywhere (state chip, outline style, the word "Đề xuất"), and the approve action states exactly what it will post.
3. **Calm density.** Accountants scan hundreds of rows. Prefer compact rows, aligned numbers and quiet chrome over big cards and whitespace for its own sake. Density comes from alignment and hierarchy, not from smaller text.
4. **Vietnamese first.** Copy, typography, number and date formats are designed for Vietnamese and then translated to English, never the other way round.
5. **Exact numbers.** Money is never rounded for display unless the label says so, digits are tabular, amounts are right-aligned, and totals visibly reconcile.
6. **One bold thing per view.** One accent color, one primary action, one memorable visual per page. Everything around it stays quiet.
7. **Accessible by default.** WCAG 2.2 AA is the floor, not a later task.

## 3. Foundations

### 3.1 Color

All colors are tokens in [packages/ui/src/styles/globals.css](packages/ui/src/styles/globals.css) (OKLCH, light on `:root`, dark on `.dark`). The marketing site has its own token file, [apps/web/src/app/globals.css](apps/web/src/app/globals.css), with names of its own (`bg`, `surface`, `fg`, `line`, `accent`, `ok`, `warn`, `bad`); its values equal the app's counterparts in both themes, except `fg` (the primary text: softer on the marketing site in light mode, `oklch(0.2 0.02 285)` against the app's `oklch(0.141 0.004 285.8)`, and `oklch(0.97 0.002 260)` against the app's soft off-white `oklch(0.942 0.002 260)` in dark mode) and `bg` in the light theme (the app workspace sheet is pure white `oklch(1 0 0)` nested inside the calm cool-gray `--sidebar` L-frame `oklch(0.955 0.004 290)`, while the marketing site keeps `oklch(0.985 0.003 290)`; dark mode stays identical). The `parity` map of the token block lists the counterparts and `tools/test/design-tokens.test.ts` holds them equal. The exact values of every token, per theme and role, are in the token block at the top of this file; the CSS files stay the source of truth.

Components use token classes only; `pnpm lint` rejects palette classes and literal colors in `apps/app` and `packages/ui` ([tools/ui-colors.mjs](tools/ui-colors.mjs)). `apps/web` follows the same rule by convention until it moves onto `@ludy/ui`.

Roles (app token names; the marketing counterparts are in the token block):

| Token | Role |
| :--- | :--- |
| `background`, `card`, `popover` | Page canvas, raised panels, overlays. Three surface levels at most per screen. |
| `foreground`, `muted-foreground`, `subtle-foreground` | Primary text, secondary text, captions. `subtle-foreground` only for text that may be skipped, and only where it still reaches 4.5:1. |
| `border`, `input`, `field-border`, `ring` | Hairlines of cards and dividers, field fills, the border of fields and checkboxes, focus ring. `field-border` reaches 3:1 against `background`, `card` and `popover` in both themes (WCAG 1.4.11); `border` stays a hairline and is never a field boundary. |
| `secondary`, `muted`, `accent` (and their `-foreground`) | Quiet fills: secondary buttons, hover rows and tinted blocks, hover and selected menu items. Neutral; `accent` here is shadcn's hover fill, not the brand accent. |
| `link` | Link text. |
| `sidebar-*` | The sidebar's surface, text, current item, hover fill, divider and ring. |
| `scrollbar` | The thumb of every scrollbar: thin, on a transparent track, in both themes (never the platform's light default). |
| `primary` | The one accent: the primary action, focus, current selection. Never decoration. |
| `brand`, `brand-lip`, `brand-ink`, `brand-spark`, `brand-spark-lip`, `brand-spark-ink` | The logo mark only: its violet keys, the teal Y key, their lips and their letters (1.2). |
| `success`, `warning`, `destructive` | Semantic states (balanced/approved, needs review, error/reject). Separate from the accent; never used for decoration. |
| `proposal` | AI-proposed data nobody has approved yet (below). |
| `image-surface` | Behind an image made for a white page, in either theme (the tax portal's CAPTCHA, [#325](https://github.com/DOS/Ludy/issues/325)). |
| `label-red` to `label-pink` | The hues a member picks for a post label in Engage ([#639](https://github.com/DOS/Ludy/issues/639)); gray uses the neutral tokens. |
| `chart-1..5` | Reserved for data series (no chart uses them yet). Sequential ramp for one measure; use semantic tokens for good/bad. |

Rules:

- About 90 percent of any screen is neutral. The accent marks what to do next; semantic colors mark state.
- Neutrals carry a slight hue bias toward the accent in light mode; dark mode uses calm neutral graphite (hue `260`, chroma `0.002-0.006`, [#14099](https://github.com/DOS/Ludy/issues/14099)). No pure mid-grey.
- No gradients on text, buttons or backgrounds. No radial glows, no glass blur as decoration, no colored shadows.
- Both themes are designed, not inverted: check contrast and the accent separately in each. Light is the default everywhere (the owner's decision, 2026-10-19): the app opens light and lets each user pick light, dark or system (next to the language switch and in the command palette; applied before first paint by `apps/app/public/assets/theme-boot.js`); the marketing site is light unless the visitor turns dark on with its toggle. The marketing site offers only light and dark (it is another origin, so the app's setting does not reach it); only the app can follow the system, when the user chooses "system".
- `proposal`: AI-proposed data nobody has approved yet. Use the `proposal` badge variant and a dashed `border-proposal` outline (the AI Inbox journal card does), never the accent, so principle 2 has one consistent look.

### 3.2 Typography

- **Every font must ship the Vietnamese subset** and render stacked diacritics (`Ở`, `ữ`, `ặ`) cleanly at all weights. Test with "Hoá đơn giá trị gia tăng, Thuế GTGT được khấu trừ, Người mua hàng" before adopting a face.
- At most two families: `Be Vietnam Pro` (`font-sans`) for headings, body, UI, money amounts, and numeric counters, and `JetBrains Mono` (`font-mono`) strictly for tax IDs (MST), GL account codes, voucher/invoice IDs, hashes, and `<kbd>` shortcuts (never for money amounts, KPI counters, or decorative labels).
- Subset to latin, latin-ext and vietnamese, `font-display: swap`, self-hosted in production (no third-party font requests from the app). Use the variable font where the family has one (JetBrains Mono); Be Vietnam Pro has none, so the app ships the four static weights its UI uses, 400 to 700. The app's files and their OFL licenses live in `packages/ui/src/fonts/`; the marketing site loads the same faces through `next/font` (Be Vietnam Pro 400, 500 and 600; JetBrains Mono 400 and 500, `apps/web/src/app/fonts.ts`). The families, weights and CSS variables are in the token block.
- Line height: running text at least 1.55 (the marketing body is 1.6; the app's UI text takes Tailwind's own line heights, 1.43 at 0.875rem), headings at least 1.12. Letter spacing on headings no tighter than -0.025em, or diacritics collide. No all-caps on Vietnamese phrases longer than two words; uppercase labels get `tracking-wide` (+0.025em).
- Line length 60 to 75 characters for running text.
- Money and numeric counters: `Be Vietnam Pro` with `tabular-nums whitespace-nowrap` (`font-variant-numeric: tabular-nums; white-space: nowrap;`) wherever digits line up.

Scale as shipped (rem at 16px root, measured 2026-11-02; new screens follow it):

| Role | Marketing | App |
| :--- | :--- | :--- |
| H1 / hero | 2.375, 3 from 640px, 3.75 from 1024px (3.5 on app pages), weight 600 | 1.25 (`PageHeader`; 1.125 on some older screens), weight 600 |
| H2 | 1.75, 2.25 from 640px | 1 or 0.875 |
| H3 | 1.125 to 1.5 | 0.875 |
| Body | 1 to 1.125 | 0.875 |
| Small / caption | 0.875 | 0.75 |

Weights: 400 body, 500 UI labels, 600 headings. 800 is not used; size and spacing make hierarchy, not extreme weight.

Exception ([#2359](https://github.com/DOS/Ludy/issues/2359)): the home page's headline is a long sentence, so its H1 is 1.875 below 640px instead of 2.375; that keeps it to 4 lines at 360px to 390px in both languages (5 or more at 2.375), with the Vietnamese compounds (`Hệ điều hành`, `doanh nghiệp`, `trọn gói`, `AI agent`, `đồng nghiệp`) held together by non-breaking spaces in the copy. From 640px up it follows the row above.

### 3.3 Shape (radius)

Feedback on v2 was that controls looked dated because they were too round. Measured on 2026-10-18: Stripe primary buttons 4px, Raycast 6px, Attio 10px, Linear and Vercel pill only for small marketing nav buttons. A July 2026 survey of 514 design systems found pills most common overall (32 percent) but concentrated in consumer products; finance and B2B tools sit at 4 to 12px. Ludy is a finance tool.

| Element | Radius |
| :--- | :--- |
| Buttons, inputs, selects, segmented controls | 6px (`--radius: 0.375rem`; components use `rounded-lg`, which is `--radius`; the `sm`, `xs` and small icon buttons use `--radius-md`, 4.8px) |
| Cards, panels, table containers | 8px (cards use `rounded-xl`, `--radius` times 1.4, about 8.4px) |
| Dialogs, sheets, large marketing tiles | 12px maximum |
| Chips, status badges, avatars, toggles | Full round allowed; these are small and not actions |
| Table cells, dividers | 0 |

Never more than 12px on a container, never pill on a primary action. Radius follows hierarchy: a smaller element inside a larger one gets the same or a smaller radius. The radius scale of `packages/ui` is in the token block; the marketing site uses Tailwind's default radii, where `rounded-md` is the 6px of its buttons.

### 3.4 Space and layout

- 4px base unit. Scale: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 96, 128.
- Related items sit close; groups are separated by at least twice the inner spacing. Equal spacing everywhere flattens hierarchy.
- Use `gap` in flex and grid, not per-element margins.
- Marketing: max content width 1200px (the `.wrap` column adds a 1rem side gutter, 1.5rem from 640px, that also clears a phone's side system bar), left-aligned text by default. Section padding 96px desktop, 64px phone.
- Settings > Ứng dụng & Phân hệ: toggleable modules grouped under their parent App in switcher order (single-module Apps render one row; multi-module Apps like Teamwork and Marketing show an App group header with their modules underneath). Each row holds its name, a plain status badge and a checkbox switch; read-only for members, with one line saying who may change it. Turning a row off opens a destructive confirmation ("Xác nhận tắt" and "Giữ nguyên", focus on the safe one) that says what stays and what pauses; turning it on has no question. A refusal (an open recording or live ad launch) shows its message under the list.
- App: a persistent 48px Global Top Bar paired with a single-column 240px (`w-60`) desktop sidebar (App Switcher at top, contextual 2-level `AppSidebarTree` submenus or direct 1-click App links on Overview/Notifications/Personal Data in the middle, and bottom-pinned `Cài đặt` at the foot; collapses cleanly to `w-0` via `[` or `sidebar-toggle-btn`), plus content; on a phone the menu is a single-column drawer (§3.8). Every app's menu fits a 1366x768 laptop without scrolling ([screens](docs/product/app-shell-3225/)). On a phone the drawer scrolls as one column, App Switcher, menu, Settings and account, so no group of a long menu hides behind the account block; the sticky phone top bar keeps >= 44px hit targets, the menu button, `<Logo />` / org name (two lines at most), quick-create, and a search icon. One icon per menu item (`apps/app/test/shell-menu-icons.test.ts`). Horizontal `<ScreenTabs>` above `<main>` are retired (#7972): distinct destinations and object lists live in the left sidebar 2-level submenus (`AppSidebarTree`), while tightly coupled sub-views of one entity or topic use in-page `<Tabs>` below `PageHeader`. List and detail sit side by side on wide screens (Notifications from `lg`, the AI Inbox from `84rem`), stacked below.
- Check every screen at 360, 768, 1280, 1920px; CI automates 360 and 1280. No horizontal page scroll at 360px; wide tables scroll inside their own container.
- Separate sections with space and typography first, hairlines second, boxes last. Do not nest cards.

### 3.5 Elevation

- Hairline borders define surfaces. Shadows are reserved for things that float: popovers, menus, dialogs, toasts, the command palette. One shadow style per level, neutral, never colored.
- Dark mode uses explicit neutral graphite OKLCH surface tiers (`sidebar` `0.205` outer L-frame -> `background` `0.238` inset workspace sheet -> `card` `0.268` -> `popover` `0.298`, while `muted` `0.278` stays clearly distinct from hover/selection `accent` `0.31`, [#14099](https://github.com/DOS/Ludy/issues/14099)), paired with `--specular-top` (`inset 0 1px 0`) subtle top-edge light on floating surfaces.
- Never combine a hairline border or ring with a wide soft shadow on the same element: a floating element takes its hairline and at most `shadow-sm`. In the app, per component, the dialogs, command palette, toasts and pickers take the hairline alone and a deal card takes its border alone. The marketing site's product mockups (the sample command palette and the phone frame) are not covered by the test yet. `packages/ui/test/no-border-with-shadow.test.ts` fails on the combination.

### 3.6 Motion & Modern Web Guidance

Ludy targets instantaneous, tactile UI feedback (Linear/Vercel/Raycast level) using native web platform standards ([docs/plan/ui-ux-modernization.md](docs/plan/ui-ux-modernization.md), [#9197](https://github.com/DOS/Ludy/issues/9197)):

- **Zero heavy JS animation libraries:** Never add Framer Motion (`motion`), GSAP, Lottie, React Spring, or `scroll-timeline-polyfill`. Use native CSS transitions, `@starting-style`, `interpolate-size: allow-keywords`, View Transitions API (`::view-transition { pointer-events: none; }`, `.vt-card`), and CSS scroll-driven animations.
- **GPU compositor properties only:** Animate only `transform` (including `translate` and `scale`), `opacity`, and SVG `stroke-dashoffset`. Never animate arbitrary layout properties (`top`, `left`, `margin`, `padding`); disclosures (`Collapsible`, `DisclosureCard`) use `interpolate-size: allow-keywords` (`0 <-> auto`) with instant degradation when unsupported, and `SegmentedControl` / `Tabs` slide via measured `translate` and active indicator bounds.
- **Durations and physics easing tokens:** Shared CSS tokens in `packages/ui/src/styles/globals.css` and `apps/web/src/app/globals.css` define `--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1)`, `--motion-duration-press` (`120ms`), `--motion-duration-fast` (`100ms`), `--motion-duration-overlay` (`120ms`), `--motion-duration-sheet` (`140ms`), `--motion-duration-reduced` (`80ms`), `--dur-fast` (`130ms`), `--dur-med` (`200ms`), and `--dur-spring` (`260ms`). Physics spring `linear()` curves are written inline in `packages/ui/src/styles/globals.css` (never stored inside CSS custom properties), always immediately preceded by a `transition-timing-function: ease-out;` fallback, and spring overshoot is never applied to `opacity`. No cartoonish bounce or elastic motion on routine accounting UI.
- **Top-layer and discrete transitions:** Animate `Dialog`, `Sheet`/`Drawer` (including `PeekSheet` and the Vy drawer), `Popover`, `DropdownMenu`, `Menu`, `Tooltip`, and `Toast` with `origin-(--transform-origin)`, `@starting-style`, `overlay`, and `transition-behavior: allow-discrete;` placed outside the `transition` shorthand. Popovers, dropdowns, and menus use crisp `@starting-style` opacity fades without spatial `translate` or container `scale < 1` (keeping `44px` mobile hit targets exact on frame 0) and `0s` `[data-closed]` exit with `inert` closing `Positioner` guards; `Tooltip` pairs `scale: 0.95 <-> 1` inline spring with `inert` closing guard; `Dialog` pairs `scale: 0.96 <-> 1` inline spring (`75ms` exit) with `overscroll-contain`; `Sheet`/`PeekSheet` slides smoothly with `translate` (`140ms` enter / `75ms` exit) while `PeekSheet` stays mounted until close finishes; and `Toaster` keeps closing toasts mounted for a `180ms` exit transition.
- **Purposeful motion and content at rest:** Motion answers an action or shows what changed (a row moving to "Đã duyệt", a total reconciling). Status that is not changing does not pulse or blink. Marketing pages keep content fully visible (`opacity: 1`) at rest; pure-CSS scroll reveals (`animation-timeline: view()` + `animation-range: entry`) must sit inside both `@media (prefers-reduced-motion: no-preference)` and `@supports ((animation-timeline: view()) and (animation-range: entry))`, with zero JS fallback. The one ambient loop allowed on `apps/web` is the hero chart's proposal path.
- **Per-rule `prefers-reduced-motion`:** Use `@media (prefers-reduced-motion: no-preference)` / `motion-safe:` to opt in to spatial motion/scaling/scroll reveals, and `@media (prefers-reduced-motion: reduce)` to shorten opacity fades to `80ms` (`--motion-duration-reduced`), snap sliding indicators, disable `::view-transition-*` animations (`::view-transition-group(*)`, `::view-transition-old(*)`, `::view-transition-new(*)`), and skip exit unmount delays (such as `Toaster` `180ms` closing state) while keeping non-motion color/border feedback and essential loading spinners (`<Spinner>` `data-slot="spinner"` and `<Button loading>` `data-slot="button-spinner"`, WCAG 2.3.3; `packages/ui/test/spinner-reduced-motion.test.ts`) working under reduced motion.
- **Browser fallback policy:** Every progressive capability (`linear()`, `@starting-style`/`allow-discrete`, `interpolate-size`, `document.startViewTransition`, `content-visibility: auto`, `animation-timeline: view()`, `@view-transition`, IME `isComposing || keyCode === 229`) must degrade cleanly without JS errors, stuck `opacity: 0` elements, or lost keyboard focus.
- **Mandatory Modern Web Guidance lookup:** Before editing HTML, CSS, or client-side DOM interactions in `packages/ui`, `apps/app`, or `apps/web`, run `pnpx modern-web-guidance@latest search "<topic>"` and `pnpx modern-web-guidance@latest retrieve "<guide-id>"` and follow the retrieved accessibility and fallback guidance.
- **Forbidden motion:** No marquees, no auto-advancing carousels, no hover zoom on images, no scale-on-hover buttons, and nothing flashing more than three times per second (WCAG 2.3.1).

### 3.7 Icons

- `lucide-react`, stroke 1.5, 16px in dense UI and 20px elsewhere, colored with `currentColor`. The default is set once, not per icon: `<IconDefaults>` (`packages/ui/src/components/icon-defaults.tsx`) wraps the app's root, and one stylesheet rule does the same on the marketing site, whose sections ship no client JavaScript. Spinners and check marks are the exceptions: they draw heavier (2 to 3) so they stay legible when small, and name their width themselves (never 2 on the marketing site, where the rule would turn it into 1.5). `packages/ui/test/icon-stroke.test.ts` and `apps/web/test/icon-stroke.test.ts` hold both.
- An icon sits beside its label. No icons inside colored rounded tiles above headings. No emoji as icons.

### 3.8 App shell, sidebar and workspace chrome

1. **Persistent Global Top Bar (`48px` height, HubSpot pattern, [#4923](https://github.com/DOS/Ludy/issues/4923)):**
   - Anchored at `48px` (`h-12`, sticky top) across ALL authenticated org screens (`Overview`, `Notifications`, all Apps, `Settings`, `Audit`, `Personal Data`) so global controls never disappear or shift columns across routes.
   - **Left:** `<Logo />` linking to Home (`/$slug/overview`) plus the desktop sidebar collapse/expand toggle (`[`, `sidebar-toggle-btn`) on every org screen ([#7972](https://github.com/DOS/Ludy/issues/7972)). Never hide `<Logo />` on Home or Notifications.
   - **Center:** Global `CommandPalette` search trigger (`⌘K` / `Ctrl K`).
   - **Right utility cluster (fixed order across every route):** (1) **Vy** quick drawer/assistant trigger (`vy.use` / AI-off fallback), (2) universal quick-create `+` menu (tasks, notes, contacts/deals, eSign envelopes, and document upload / `Tải chứng từ lên`, filtered by enabled modules and role permissions), (3) **Notifications** bell link/trigger with unread badge, (4) subtle AI budget meter indicator (`AiMeter`) when AI is enabled and a budget applies, and (5) `AccountPopover` (Settings moved to the bottom of the left app rail per [#7958](https://github.com/DOS/Ludy/issues/7958)).
   - **User / Account Popover (`AccountPopover`) & `OrgMenu`:** Built with `@ludy/ui` `Popover` (or `DropdownMenu`), never raw HTML `<details>`/`<summary>`. Keeps subtle active-org context visible on the trigger and contains: (a) user identity and active organization switcher (`OrgMenu`, `/clients` when `orgs.length > 1`, and `Add organization`), (b) inline `SegmentedControl` for Theme (`Sun`/`Moon`/`Monitor`) and Language (`VI`/`EN`), (c) Help (`Góp ý / Hỗ trợ`) and System Status links, and (d) Sign out.
   - *Superseded v4.4 chrome rule:* Pre-4.5 placement of `<Logo />` behind `!railOnly` and relocating `AccountPopover`, `⌘K`, `+`, Bell, and Settings between the `64px` rail foot and the `224px` panel foot depending on `railOnly` is superseded by v4.5.

2. **Unified 256px Contextual Sub-Sidebar (`w-64`) beside 72px AppRail (328px total chrome, [#7972](https://github.com/DOS/Ludy/issues/7972), [#11740](https://github.com/DOS/Ludy/issues/11740), [#11755](https://github.com/DOS/Ludy/issues/11755)):**
   - **App rail (`AppRail`):** collapsed (the default) it is `72px` wide and stacks each icon over its short English product name (1.1, [#11989](https://github.com/DOS/Ludy/issues/11989)) in `text-xs`, Slack/Lark style, with badges on the icon; expanded it is `200px` with the name beside the icon. The Collapse/Expand button follows the same item layout as `Cài đặt` above it and always shows its label. The mobile drawer keeps icon-only 44px items.
   - **Unified sub-sidebar width (`w-64` / 256px):** Both the shell contextual sidebar (`apps/app/src/routes/org-layout.tsx`, `border-r border-sidebar-border bg-sidebar`) and Messenger's channel sidebar (`apps/app/src/routes/messenger.tsx`) share the exact `w-64` (`256px`) desktop width token (`DESKTOP_SUB_SIDEBAR_WIDTH_CLASS` / `DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS`) beside the collapsed `72px` `AppRail` (`328px` total chrome) so switching apps causes zero horizontal jump and Vietnamese navigation labels fit without truncation. The shell sidebar collapses cleanly to `w-0 overflow-hidden border-r-0` via `[` or `sidebar-toggle-btn` (restoring focus to `sidebar-toggle-btn` when collapsed from inside).
   - **Top App Switcher (`app-switcher-trigger` -> `app-switcher-popover`):** Interactive trigger showing the active App's icon badge, full readable name (`Tổng quan`, `Cộng tác`, `Tài chính`, `Engage`, `Nhân sự`, `Ludy eSign`, `Ludy AI`, or `Cài đặt`), and chevron; opens a Base UI `Popover` listing `Tổng quan` and all installed, role-visible Apps (`APP_ORDER`) with horizontal icon + full name + unread dot + active check + `markPendingPath`.
   - **Grounded Overview / org-level routes:** On `Overview`, `Notifications`, and `Personal Data` (where no App or `Settings` is active), the sidebar body displays `Tổng quan` plus direct 1-click horizontal links to every installed App so the sidebar stays useful and never jumps width. `EntitySwitcher` (multi-legal-entity accounting) renders contextually on Finance and Settings entity routes when `entities.length > 1`.
   - **Bottom-pinned Settings footer:** Full-width horizontal `Cài đặt` row (`rail-settings-link`, `/$slug/settings`) pinned at the bottom (`mt-auto border-t border-sidebar-border/60 pt-2`) on both desktop and mobile ([#7958](https://github.com/DOS/Ludy/issues/7958), [#7972](https://github.com/DOS/Ludy/issues/7972)).
   - **Responsive mobile (`< md`):** Sticky compact Top Bar (`>= 44px` hit targets per [#3588](https://github.com/DOS/Ludy/issues/3588)) paired with `NavDrawer` (`Sheet`). Inside `NavDrawer`, keep the exact same single-column App Switcher, Search + `+`, 2-level submenus, Bell, Settings, and `AccountPopover` (portaled into the drawer container so the browser's top layer never leaves it inert), all with `>= 44px` touch targets.

3. **2-Column Notifications Master-Detail (Clarify pattern, `/$slug/notifications`):**
   - **Desktop (`>= lg`):** Persistent left notification feed pane (filter tabs/pills `All` / `Unread` / `By app`, mark all read, `J`/`K` keyboard row navigation, unread indicators, NT-2 grouping) beside a right inline detail pane rendering the selected notification's summary, provenance, and source record/approval action directly in context without losing feed position or shifting global chrome.
   - **Mobile / tablet (`< lg`):** Single-column feed opening the detail view inside a `Sheet` cleanly (or navigating for grouped runs), returning focus to the row on close.

4. **Role x Enabled-App Global Home (`/$slug/overview`):**
   - **Anchored top block:** Plain greeting + `Hôm nay cần bạn` hero queue + compact inline **Vy** prompt bar (§1.1 and §5.6: Vy is both coworker and assistant; works cleanly with AI off; humans approve money, messages, and spend; model calls run through the AI budget meter).
   - **Modular app summary blocks:** Filtered by BOTH `enabledModules` (ADR-0053) AND the current member's permissions/role (Finance tax deadlines in the next 30 days & pending voucher approvals shown by default only for Finance-permitted roles; Engage upcoming meetings/deals/inbox; Teamwork My work & quick notes; HR pending approvals/announcements for HR-permitted roles or `Cổng nhân viên` for members; eSign pending envelopes). Empty app blocks collapse to a quiet single line; `Tải chứng từ lên` moves from the top-right Home header into the Top Bar `+` menu.
   - **`Tùy chỉnh` (`Customize`) mode:** Members can toggle block visibility and reorder blocks (pointer drag PLUS accessible Move Up / Move Down buttons per WCAG 2.5.7), plus "Reset to role defaults", persisted per user per org in PostgreSQL via `Runtime.execute()` and synced across desktop and phone ([plan](docs/plan/ui-shell-top-bar-and-home.md)).

5. **Nested Submenu Tree, Tab IA Rule & Opt-in Full-Bleed Workspaces (app-wide standard, owner decisions 2026-12-06 and 2026-12-10, [#7972](https://github.com/DOS/Ludy/issues/7972)):**
   - **Tab & Navigation IA Rule (no floating `<ScreenTabs>` above `PageHeader`):**
     - **Distinct destinations / object lists** (including all 10 `TAB_GROUPS`: `Việc`, `Liên hệ`, `Bài đăng`, `Quảng cáo`, `Chứng từ`, `Bán hàng`, `Sổ sách`, `Kho`, `Thuế GTGT`, `Bảng lương`) live in the left sidebar as collapsible 2-level submenus (`AppSidebarTree`), auto-expanded when any child route is active and strictly filtered by installed modules and role permissions. Never render a floating horizontal `<ScreenTabs>` bar above `PageHeader`.
     - **Tightly coupled sub-views of ONE entity or topic** (for example Billing: Plan / Payment Method / Invoices, or Detail pages such as Meeting, Envelope, or Employee Detail) use in-page `<Tabs>` inside `PageCanvas` below `PageHeader`.
     - **Never stack two horizontal tab bars on the same screen.**
   - **Nested directly under the parent item:** Whenever any menu item inside the `240px` sidebar (`apps/app/src/components/app-nav.tsx`) owns contextual sub-items (for example: `Dự án` listing projects and optional Accordion sub-features, `Việc` listing `Việc của nhóm / Việc của tôi / Hộp thư / Hôm nay / Sắp tới / Danh sách`, `Ghi chú` listing `Nhật ký ngày / Sổ tay`, `Tài chính` voucher/sales/tax/stock/books sub-groups, `Engage` inbox/contacts/social/ads sub-groups, `Nhân sự` payroll sub-groups, or `Cài đặt` groups), its submenu MUST render **nested directly underneath its own parent menu item** (indented with a subtle vertical guide line `border-l` and collapsible chevron), NEVER detached in a separate block below sibling menu items.
   - **1-line entity header + optional `Customize navigation`:** For multi-view entities such as Projects, default to **Tabbed Navigation** in a single compact header bar (~46px) with the item count badge placed directly on the active tab (no redundant second title/count row), and offer a per-user `Tùy chỉnh điều hướng` (`Customize navigation`) preference to switch between **Tabbed Navigation** and **Accordion sidebar navigation** (where entity sub-tabs nest directly underneath the entity item in the sidebar).
   - **Opt-in Full-Bleed Workspaces:** Dense interactive workspaces (Kanban boards, multi-column task tables, timelines, and 3-pane note editors such as `/$slug/projects/$id`, `/$slug/my-work`, and `/$slug/notes`) opt out of the `max-w-6xl` cap in `apps/app/src/routes/org-layout.tsx` (`max-w-none`) so content uses the full viewport width, while standard overview, form, list, and settings screens retain `max-w-6xl`.

6. **Vy Floating Bottom Dock (Clarify + HubSpot Breeze hybrid, [#10345](https://github.com/DOS/Ludy/issues/10345)):**
   - **Vy-only invariant (§1.1 and §10):** Only Vy (`gm`) has the persistent floating bottom dock across authenticated org screens. Never add separate floating chat boxes, per-coworker dock switchers, or `"Hỏi <name>"` controls for operational coworkers (`Ly`, `Uy`, `Dy`, `My`, `Ty`).
   - **Three states plus minimize toggle:**
     - *Idle:* Slim centered floating pill (`min-h-11` / 44px, `max-w-[440px]`) with sparkle icon, single-line prompt input, send button, and a minimize-to-corner toggle persisted in `localStorage` (`ludy:vy-dock:minimized`).
     - *Focused:* Reveals 2 to 3 screen-contextual prompt chips directly above the pill only on focus or click (never hover-only; `Escape` dismisses; IME-safe `Enter` or chip click opens `VyDrawer` and auto-submits). Suggestions are strictly filtered by enabled modules and member role (regular HR members never see manager payroll or approval prompts).
     - *Background running:* When Vy has an active SSE stream and the user closes the desktop `VyDrawer`, the stream stays alive while a compact semantic-token status pill reopens `VyDrawer` on click. The stream is strictly scoped to `orgId` and aborted immediately on `orgId`/`slug` switch or unmount.
     - *Compact mode (`social/inbox`, [#13287](https://github.com/DOS/Ludy/issues/13287)):* On CRM Customer Inbox (`/$slug/social/inbox` and `/o/$slug/social/inbox`), the dock starts collapsed as a compact `min-h-11` (`>= 44px`) bottom-right trigger (`fixed right-4 bottom-0 pb-3 z-30`) without overwriting `ludy:vy-dock:minimized`. At `xl+`, the inbox reserves a 56px bottom gutter inside the workspace canvas (`pb-14`, decoupled from transient modal overlays to avoid layout jumps) so the trigger never overlaps the reply composer, conversation list, or facet rail; on `md..lg`, `md:pb-16` plus `useScrollRoom` keep scrolling clear. Clicking the compact trigger expands the standard Vy composer with CRM contextual prompt chips (`getVyDockSuggestions` for `crm`); `Escape`, minimizing, submitting, or blurring with an empty draft collapses it cleanly back to the compact trigger.
   - **Smart auto-hide, scroll room, and motion:** Desktop-only (`hidden md:flex`), sticky `z-30` inside the main column (or fixed bottom-right in compact mode), registering `useScrollRoom(dockRef, 'bottom')` and `md:pb-20` on non-`fullBleed` `<main>` while visible. Auto-hides when `VyDrawer` is open, on `/messenger`, `/vy`, and `/sign/ceremony` (with or without `/o` prefix), when AI is off / `vy.use` is missing / AI budget is at `stop`, when modals or palettes (`CommandPalette`, `QuickCaptureDialog`, `NavDrawer`) are open, and when bottom overlays (`ProjectBulkActionBar`, `MyWorkFocusBar`, `InboxBulkActionBar`) mount via `useSuppressVyDock`. Uses `@starting-style`, separate `transition-behavior: allow-discrete`, compositor-only `opacity`/`translate`, `prefers-reduced-motion`, semantic design tokens only, clear `:focus-visible` outlines, and `>= 44px` hit targets.

## 4. Components (`packages/ui`)

Components come from shadcn (base-nova style on Base UI) and are themed only through tokens. Add new ones with `pnpm dlx shadcn@latest add <name>` in `packages/ui`.

### 4.1 Buttons

- Sizes: 28px (`sm`, toolbars and table rows), 32px (`default`, app), 36px (`lg`, forms and dialogs), 40 to 44px (marketing CTAs and touch-first screens). Hit target never below 24x24px, and under the phone breakpoint (below `md`, 768px) every button and tab (and the Home app links) is at least 44px high: the `Button` and `TabsTrigger` sizes carry `max-md:min-h-11` (the icon sizes `min-w-11` too), padding and height only, never the font (#3588).
- Variants: `default` (primary, one per view), `outline` / `secondary`, `ghost` (toolbars), `destructive` (tinted, not solid red, unless it is the confirm step of a destructive dialog), `link`.
- Labels are verbs in sentence case that say what happens: "Duyệt bút toán", "Xuất Excel", "Gửi lời mời". The resulting toast uses the same verb: "Đã duyệt bút toán".
- No arrow appended by default, no gradient, no glow shadow, no scale on hover. Press feedback is a tactile GPU spring (`ludy-tactile` + `motion-safe:active:not-aria-[haspopup]:scale-[0.97]`, opting out under `prefers-reduced-motion: reduce`), transitioning only explicit color, border, shadow, and `scale` properties (never `transition-all`).
- Loading keeps the label and width, adds a spinner, and disables the button. It is `<Button loading={isPending}>`, never a `<Spinner>` placed in the button: the label stays in the flow (invisible by opacity, so the width does not change and it stays the button's name), the spinner is centered over it at the button's icon size and is `aria-hidden`, and the button gets `aria-busy`, `data-loading` and a native `disabled`, so a second press cannot repeat the action (#2116). The result is announced by the toast or the screen, not by keeping focus on a dead control. `packages/ui/test/button-loading.test.ts` holds the markup and `apps/app/test/button-loading.test.ts` fails on a Spinner inside a `Button`; only the paused Social screens are listed as exceptions (decision D5).

### 4.2 Forms

- Label above the field, always visible; placeholder is an example, never the label.
- Validate on blur and on submit, not on every keystroke. The error says what is wrong and how to fix it ("MST phải có 10 hoặc 13 chữ số"), sits under the field and is linked with `aria-describedby`.
- Do not ask for the same information twice in one flow (WCAG 3.3.7). Allow paste into one-time-code fields and let password managers fill credentials (WCAG 3.3.8).
- Money inputs accept "32832000", "32.832.000" and "32,832,000" and display Vietnamese grouping on blur. Values travel as decimal strings (see AGENTS.md).
- Fields and checkboxes draw their border with `field-border`, never `input` or `border` (3.1, #2114).

### 4.3 Tables

- Row height 36px, the only density built; 44px (comfortable, for touch) is the target for touch-first tables. Sticky header. Zebra striping off; hover row tint on.
- Amounts right-aligned, tabular, same number of decimals in a column; codes and account numbers in the numeric face; text left-aligned.
- Totals row visually separated by a stronger rule, never by color alone.
- Empty, loading (skeleton rows of the right height) and error states are designed for every table.

### 4.4 Status chips

- Small, full-round, text plus a semantic color, never color alone: "Đề xuất", "Cần xem", "Đã duyệt", "Từ chối", "Lỗi".
- One chip vocabulary across the apps so the same state always looks the same.

### 4.5 Overlays

- Dialog for decisions that block (approve with step-up, destructive confirm). Sheet for side detail on narrow screens.
- `Sheet` (`packages/ui/src/components/sheet.tsx`) is the panel at the right edge for adding or reading one record without leaving the list (adding a contact or a company, #3586): full screen on a phone, a 28rem column from `sm` up, a fixed header (`SheetHeader`, title and a short line), a scrolling `SheetBody`, a fixed `SheetFooter` that keeps Save in view, and a close button whose name the caller gives. Esc, the close button and the backdrop cancel; focus moves in and returns to the trigger. Fields follow 4.2: the ones used most first, the rest folded in a "Thông tin thêm" section. A form in a panel goes through `FormPanel` (`apps/app/src/components/form-panel.tsx`): Cmd or Ctrl plus Enter saves from any field, and typed input is not dropped without asking (Esc or the close button show "Tiếp tục nhập" or "Bỏ thay đổi"; a click on the dimmed page never closes a form). Tasks create and edit use it (#3606): the list is the first thing on the screen, "Thêm việc" asks for the title first, and a title an open task already has shows "Đã có việc này" with a link. Popover (`packages/ui/src/components/popover.tsx`, #3597) for small pickers and a list's filters: one button that shows how many are on, a panel of fields under it, Esc or a click outside closes it and focus returns to the button (Team tasks: status, assignee, due, origin and sort; the search box stays in view). Toast for results, with an undo where the action allows it.
- Focus moves into the overlay and returns to the trigger on close. Overlays never cover the focused element (WCAG 2.4.11).

### 4.6 Chrome and utility controls (`SegmentedControl`)

- `@ludy/ui` `SegmentedControl` (`packages/ui/src/components/segmented-control.tsx`, `role="radiogroup"` with `role="radio"` items and `aria-checked`, 28px to 32px desktop height, `max-md:min-h-11` and `max-md:min-w-11` mobile hit targets): crisp pill/button group with `bg-muted` track and `bg-background text-foreground shadow-xs` active thumb, supporting arrow-key roving focus (`Home`, `End`, left/right/up/down).
- **Rule:** Every 2-to-4 option chrome or view preference (`Theme`: Light `Sun` / Dark `Moon` / System `Monitor`; `Language`: `VI` / `EN`; `View`: Board / List; `Density`: Compact / Comfortable) MUST use `SegmentedControl`, never `<NativeSelect>` (`<select>`). Icon-only segment items carry both `aria-label` and a tooltip (`title`).
- **Theme sync invariant:** `apps/app/src/lib/theme-runtime.ts` must keep `<html>.classList.contains('dark')`, `root.style.colorScheme`, `localStorage('ludy-theme')`, and React `useSyncExternalStore` strictly synchronized (handling `event.key === null` storage clears, `storageArea` checks, legacy key events, `focus`/`pageshow` re-sync, external `<html>.classList` drift when not printing, and re-syncing on `startThemeSync()`).

### 4.7 World-class visual rhythm, layout primitives, copy budgets, and CI ratchets (4.6, #7771)

Every app screen follows a restrained, scannable rhythm benchmarked against Linear, Notion, Attio, Stripe/Mercury, Rippling, and Documenso:

- **Shell and canvas (Linear / Notion):** Wrap screens in `PageCanvas` with consistent horizontal rhythm and opt-in full-bleed mode for boards/tables; render nested module navigation through `AppSidebarTree` directly beneath its parent item.
- **Entity headers and tabs (Rippling / Documenso):** Multi-view entities use a single-line `EntityHeaderBar` with at most 4 primary tabs, concise count badges, and one primary action on the right.
- **Lists and filters (Attio):** Data views pair a compact `FilterBar` with `@ludy/ui` `Table` / `DataTable` primitives, never raw HTML `<table>`, `<select>`, `<textarea>`, `<input type="checkbox">`, `<dialog>`, or `<details>`.
- **KPIs and progressive disclosure (Stripe / Mercury):** Pair `StatStrip` for headline figures, `CopyField` for copyable identifiers/URLs, `DisclosureCard` or `Collapsible` for optional secondary sections (animating `0 <-> auto` smoothly with `interpolate-size: allow-keywords` and instant fallback when unsupported), and `InfoPopover` for accounting/legal/policy detail instead of inline prose walls or native `title=` tooltips. `Empty` uses a calm subtle neutral surface (`border-border/60 bg-muted/25`), reserving `border-dashed` for `ProposalSurface`.
- **Typography floor:** Never use sub-12px micro-fonts (`text-[10px]` / `text-[11px]`); `text-xs` (12px) is the minimum UI size.
- **Copy budgets and zero-allowlist rules:** Page subtitles stay to one line (`<= 75` characters); inline UI strings stay `<= 140` characters, moving deep explanations into `InfoPopover` keys (`*Info`, `*Help`, `*Legal`, `*Popover`, `*Details`, `*Body`, `*Disclaimer`, `*Checklist`). User-facing i18n copy in `vi.ts` and `en.ts` must contain zero leaked GitHub issue IDs (`#NNNN`) and zero internal dev jargon (`decimal.js`, `SubjectVault`, `Stage N`, `Haversine`, `Crove`, `tác tử AI`, `khóa tác vụ`).
- **Automated CI ratchets (`pnpm lint`):**
  - `tools/ci/ui-primitives-ratchet.mjs` (`tools/ci/ui-primitives-baseline.json`) blocks any new or increased occurrence of raw HTML controls (`raw-checkbox`, `raw-select`, `raw-textarea`, `raw-table`, `raw-dialog`, `raw-details`), `<12px` `micro-font`, or `native-title` across `apps/app/src/{routes,components}`.
  - `tools/ci/i18n-copy-ratchet.mjs` (`tools/ci/i18n-copy-baseline.json`) enforces the zero-allowlist issue-ID/jargon rules across `vi.ts` and `en.ts` and blocks any new `>140`-char inline key in `vi.ts`.
  - Both scripts support `--update-baseline` so cleanup PRs shrink the baseline downward; never raise a baseline count.

## 5. Interaction patterns

### 5.1 Human approval of AI proposals (AI Inbox, agent proposals)

Every proposal screen answers, in this order:

1. **What is proposed**: the exact entry or action, in the form it will be posted (Nợ / Có lines, amounts, accounts).
2. **Why**: the evidence (the source document side by side) and the deterministic checks with their results (tổng dòng, thuế suất, MST, mã CQT, trùng lặp). A failed check is shown first and blocks approval or requires an explicit override with a reason.
3. **Who proposed it**: the agent or rule, its confidence signal in plain words ("Theo quy tắc đã học: cùng mặt hàng của nhà cung cấp này"), never a bare percentage.
4. **What happens next**: the approve button names the outcome ("Duyệt và ghi sổ"); step-up two-factor appears inline when the risk requires it.

Approve, edit and reject have equal visual access (reject is not hidden in a menu). Bulk approval exists only for items whose checks all passed and is limited to what fits on one screen. Every decision links to its audit log entry.

### 5.2 Keyboard

- `⌘K` / `Ctrl K` opens the command palette on every screen of an organization. It goes to screens and runs commands, and where the apps run it also searches the org's data without Vietnamese marks: parties by name or tax code, invoices by number or party, journal entries by description or amount (`finance.search`, #673), and notes (#1745).
- In the AI Inbox and on Social posts: `J` or `N` and `K` or `P` move between items and `Enter` opens one; on a proposal's own screen `A` approves, `E` edits and `R` rejects; `Esc` closes. The keys are listed in a hint line on the screen, and every one has a pointer equivalent.
- On My work and Team tasks: `N` a new item, `J` and `K` the next and previous row, `E` edits the selected row (`X` marks a to-do done on My work). They do nothing while a field, a popover or a panel has the keyboard, and the hint line at the foot of the list names them (#3597).
- Drag interactions always have a non-drag alternative (WCAG 2.5.7): the deal board's stage select on each card is the example.

### 5.3 Empty, loading and error states

- Empty states say what will appear and give the one action that fills them ("Chuyển tiếp hoá đơn tới địa chỉ này hoặc tải file XML lên").
- Loading uses skeletons shaped like the content; spinners only inside buttons and small regions.
- Errors say what happened and what to do, in the product's voice, without apology. Kernel error codes map to messages in the i18n catalog.

### 5.4 Data visualization

- Draw to scale with one axis scale per chart; label values directly when there are few series; legends only when direct labels do not fit.
- Chart text and gridlines use theme tokens; series use `chart-*`; good and bad use semantic tokens.
- Sparklines: thin line, light area fill, emphasized last point, no axes.
- Prefer a table when exact values matter more than the shape.
- Every chart has a text alternative (a caption with the key number, or an accessible table).

### 5.5 Formats

- Money: `32.832.000 ₫` in Vietnamese (`vi-VN`), `₫32,832,000` in English (`en-GB`). Never rounded to whole đồng when the ledger holds decimals. Format through `apps/app/src/lib/format.ts` from decimal strings, never JS number arithmetic.
- Dates: `dd/mm/yyyy`, times 24-hour (`16:05`). Relative time ("2 phút trước") only for activity feeds, with the absolute time in a tooltip.
- Tax and document codes keep their official formatting (MST, ký hiệu `1C26TPT`, số `00001284`).

### 5.6 AI coworker presence and attribution

- Unify all non-inbox AI surfaces (`TodayBrief`, `TodayWeekly`, `DraftPanel`, `NoteVyPanel`, `MyWorkVyPlannerPanel`, `NotesVyOrganizerPanel`, `VyClausePanel`, `FinanceOverview` explanation, and the Ads, Social and Email surfaces of the marketing coworker: `CampaignAsk`, `BoostSuggestions` and the Boost panel it opens, `FlightDaySection` for a draft the coworker made, `MetricsSummary`, `PostAiBanner`, `AiRewrite`, `TextVariationsCard`, `SocialIdeas` board cards and `SuggestPanel`, and `EmailCampaignsPanel` list, composer and sender summary) on one consistent `<CoworkerAttribution>` header (teal-key/avatar mark, coworker name from 1.1 such as Vy/Ly/Dy/Uy, and plain-language provenance) plus a `<ProposalSurface>` dashed container (`border-dashed border-proposal/60`) whenever content is unapproved or AI-drafted.
- The header names a coworker by the org's current name for it (`useCoworkerNames`, the display name of the org-chart agent, the roster's default otherwise), never a fixed one, and says "trợ lý" only for Vy (1.1). A short source tag sits beside it, one of "Theo quy tắc", "Khớp chính xác", "Giống lần trước", "AI đề xuất" (benchmark lesson L7, #4782), set only from what the proposal recorded (a learned rule, an exact tax-code or invoice match, a counter account used before, a model or agent origin) and never from model text; a surface that recorded none shows no tag. "Hoãn" (snooze) joins Duyệt, Sửa and Từ chối, with equal weight, only where the queue already has a server-side snooze.
- Ambient AI slots silently omit or fall back to deterministic copy when AI is off; on-demand AI triggers keep core workflows usable without AI.
- The Ads, Social and Email surfaces name the marketing coworker by the org's current name for it (Uy by default) through the same header (#6747, owner decision 2026-12-06; #8204). `CampaignAsk` is only there with AI on. `BoostSuggestions` ranks posts by counts Ludy already reads, so with AI off it keeps the list and shows a plain heading with no coworker named. A flight draft the coworker made is a `ProposalSurface` with the header and the "AI đề xuất" tag; flights a person planned stay solid cards. `MetricsSummary` is a proposal surface whose tag shows once a draft exists. Live on-demand AI results (idea suggestions, post rewrites, text variations, email subject variants) render inside an accessible `role="status"` live region so screen readers announce when the coworker answers.
- **Canonical AI-draft vocabulary (`proposalSurface.draftLabels` and `proposalSurface.sourceTags.ai`):** use one shared key set across Vietnamese and English instead of per-screen variants. Never mix English (`AI Draft`) into Vietnamese copy, and never hardcode a coworker name where the org's current name (`useCoworkerNames()`) or roster token (`{marketing}`, `{finance}`) belongs:

| State | Vietnamese (`vi.ts`) | English (`en.ts`) | Catalog key |
| --- | --- | --- | --- |
| Unapproved AI draft | `{name} soạn nháp` | `Drafted by {name}` | `proposalSurface.draftLabels.draftedBy` |
| AI-assisted / edited content | `Có nội dung do {name} viết` | `Includes text by {name}` | `proposalSurface.draftLabels.assistedBy` |
| On-demand AI suggestion | `{name} gợi ý` | `Suggested by {name}` | `proposalSurface.draftLabels.suggestedBy` |
| Recorded AI source tag | `AI đề xuất` | `AI suggested` | `proposalSurface.sourceTags.ai` |

### 5.7 Offline SHA-256 verification, proof cards and optional hash anchoring (ADR-0069)

Any app that seals PDFs, audit packs, invoices, payslips, or signed minutes reuses the shared eSign verification components rather than building custom hash checkers:

- **Offline SHA-256 Verification & Proof Card:** reuse `SignVerifyProofCard` and `SignVerifyStepsStrip` (`apps/app/src/components/sign/sign-verify-proof-card.tsx`) together with `apps/app/src/lib/sign-verify-visual.ts` (`splitSha256Blocks`, `compareSha256Fingerprints`, `resolveVerifyStepStatus`, `buildVerifyProofText`) and `apps/app/src/lib/sign-hash.ts` (`hashFileSha256`, `sha256Hex`). Verification runs 100% locally in the browser (`0` file bytes leave the device), displays an 8-block SHA-256 fingerprint comparison with first-mismatch highlighting, and produces a printable and 1-click copyable plain-text verification receipt.
- **Optional Independent Hash Anchor UI ([ADR-0069](docs/adr/0069-esign-open-hash-anchor-provider.md)):** reuse `SignVerifyAnchorBlock` (`apps/app/src/components/sign/sign-verify-anchor-block.tsx`) and `apps/app/src/lib/sign-anchor-display.ts` (`SignHashAnchorReceipt`, `shouldDisplayAnchorReceipt`, `sanitizeAnchorExplorerUrl`, `truncateAnchorHex`, `formatAnchorProviderLabel`, `buildAnchorProofSummaryLines`). The block renders nothing (`null`) when `providerKind === 'none'` or no anchor receipt exists, uses calm Web2 copy with zero crypto wallets, gas prompts, or crypto jargon, allows only public `https://` explorer URLs, and always includes the honest Vietnam legal complement note (hash anchoring complements and never replaces licensed public CA digital signatures or statutory TSA timestamps under Law `20/2023/QH15`, Decree `23/2025/ND-CP`, and Decree `337/2025/ND-CP`).

### 5.8 Calm workspace, Vietnamese search and reusable accessibility patterns (Waves 25 to 28)

Product lines building document studios, template catalogs, or multi-step operational hubs reuse these proven calm-workspace patterns:

- **3-pane full-screen document studio:** `SignPrepareStudio` (`apps/app/src/components/sign/sign-prepare-studio.tsx`) paired with `PdfPageThumbnailsRail` (`apps/app/src/components/sign/pdf-page-thumbnails-rail.tsx`) keeps the document canvas dominant with compact 2-column grouped icon tiles and zero verbose left-rail helper text.
- **Vietnamese diacritic-folding instant search:** `foldVietnameseText` (`apps/app/src/lib/sign-template-filter.ts`) maps `đ`/`Đ` to `d`, strips Unicode NFD combining marks, lowercases, and collapses whitespace so users can search Vietnamese titles with or without marks; pair with `filterAndSortTemplates` and `computeTemplateFilterCounts` for instant client-side filtering.
- **1-glance progress and readiness bars:** `SignSentProgressHero` (`apps/app/src/components/sign/sign-sent-progress-hero.tsx`), `SignSettingsReadinessBar` (`apps/app/src/components/sign/sign-settings-readiness-bar.tsx`), and `SignBulkProgressStrip` (`apps/app/src/components/sign/sign-bulk-progress-strip.tsx`) present multi-step status or setup completion in one compact top strip without stacking alert cards above primary lists.
- **Mandatory reusable accessibility invariants:**
  - Keep interactive buttons focusable while async work runs by using `aria-disabled` plus a synchronous busy `useRef` guard (never hard-disable or unmount a focused control mid-action).
  - Mount polite `role="status"` (`aria-live="polite"`) live regions empty on initial render and populate them only after user-triggered state changes.
  - Enforce 44px touch targets (`min-h-11` / `max-md:min-h-11`) on buttons, chips, and icon actions on mobile viewports.

## 6. Marketing site (`apps/web`)

### 6.1 Home page anatomy

The home page is `/`, in either language (6.5). The picks of 2026-10-19 (see the decision records) are in it.

1. Header: logo, four links (Product, Open source, Pricing, Docs), "Đăng nhập", one primary CTA ("Tự cài đặt miễn phí"), theme and language toggles; a phone menu.
2. Hero: one-sentence thesis, one supporting sentence, primary and secondary action, and the product working (the live org chart at full width, a live HTML rendering, not a screenshot with fake browser chrome).
3. Product tour: an example Ludy screen (Documents pending approval in Ludy Tài chính, invoice detail, command palette) with example data.
4. How it works: the real sequence (receive, check, propose, approve), each step with a fragment of real UI.
5. Agents (the org chart and the R0 to R3 approval matrix) and the owner's phone.
6. Apps: one card for each of the six apps of the regrouped shell in switcher order (Ludy Cộng tác, Ludy Tài chính, Ludy Engage, Ludy Nhân sự, Ludy eSign, Ludy AI; Ludy AI is the team's settings, not a coworker). Every app except Ludy AI links to its app page (6.4).
7. Trust: AI proposes and people approve, the audit log, tenant isolation, open source with the `docker compose up` command (the `#tu-host` anchor).
8. Pricing: only what is decided. No invented prices or discounts.
9. FAQ (three to six questions), footer with the app pages, the license and the repository link.

"One primary action per view" (principle 6) means the primary action of the content. The header's persistent call to action ("Tự cài đặt miễn phí") is site chrome and is exempt.

### 6.2 Claims and content

- No invented statistics, customer counts, logos, ratings or testimonials. Social proof appears only when it is real and consented.
- The marketing site in this repository describes the open-source core. DOS-only services (for example DOS ID single sign-on) belong to the private cloud layer and are not promised here.
- Name what the product does today; label future work as such ("sắp ra mắt").
- Product visuals use clearly fictional example companies and mark the data as example data once.

### 6.3 Performance budget

- Core Web Vitals at the 75th percentile: LCP under 2.5s, INP under 200ms, CLS under 0.1.
- Static sections render on the server with no client JavaScript; interactive pieces hydrate on their own.
- Two font families at most, preloaded, subset; no layout shift on font swap (matched fallback metrics).
- Product visuals are HTML and SVG, not large images. Any raster image is AVIF or WebP with explicit dimensions.
- The budget is held in CI for the pages of the site (`apps/web/test/perf.spec.ts`), with axe at 360px and desktop in both themes (`a11y.spec.ts`).

### 6.4 App pages

Each app that has its own public page on ludy.vn (the page of one product, the way 6.1 is the page of the suite), in the switcher's order: Ludy Cộng tác, Ludy Tài chính, Ludy Engage, Ludy Nhân sự and Ludy eSign ([#2280](https://github.com/DOS/Ludy/issues/2280), [#2281](https://github.com/DOS/Ludy/issues/2281), [#2282](https://github.com/DOS/Ludy/issues/2282), [#2440](https://github.com/DOS/Ludy/issues/2440), [#3235](https://github.com/DOS/Ludy/issues/3235), [#3536](https://github.com/DOS/Ludy/issues/3536), [#3550](https://github.com/DOS/Ludy/issues/3550)). Ludy Cộng tác brings together My work, Team tasks, Projects, Notes (the former Ludy Notes) and Meetings; Ludy Tài chính keeps its `/ke-toan` address; Ludy Engage presents the Inbox, CRM (the former Ludy CRM), Marketing and Reports; Ludy Nhân sự presents Employees & Departments, Recruiting, Monthly Payroll (with the Bank salary templates tab) and Declarations; Ludy eSign presents Envelopes, Templates and Verify PDF; Ludy AI has a card on the home page and no separate page.

**Routes and the registry.** One public address per page, the same in both languages (6.5), with its own title, description, canonical and social preview image named with the app. The English copy is served at the same address; inside the app it is a route under `/en` that the proxy rewrites to and nobody links to:

| App | Public address | English route (internal) |
| :--- | :--- | :--- |
| Ludy Cộng tác | `/cong-tac` | `/en/teamwork` |
| Ludy Tài chính | `/ke-toan` | `/en/accounting` |
| Ludy Engage | `/engage` | `/en/engage` |
| Ludy Nhân sự | `/nhan-su` | `/en/hrm` |
| Ludy eSign | `/esign` | `/en/esign` |

**Retired pages.** Ludy CRM had a page at `/crm` until it folded into Ludy Engage (2026-11-03), and Ludy Notes had a page at `/notes` until it became part of Ludy Cộng tác (2026-11-14). `RETIRED_PAGES` in `site.ts` maps each old address to the page that replaced it (`/crm` to `/engage`, `/notes` to `/cong-tac`); the proxy answers it, and the old `/en` twin, with a permanent redirect (301) that keeps the query, so links and search results keep working. The sitemap lists only live pages.

`APP_PAGES` in `apps/web/src/content/site.ts` is the one registry (`{ path, enRoute, module }` per app, and `appPagePath(key)`). The sitemap, the footer links and the module cards of the home page all read it. A new app page is one entry there, its copy, its two routes and its visuals, and `apps/web/test/app-pages.test.ts` fails when an entry lacks a route, an image, copy in both languages, a sitemap entry, or a link from the home card.

**The template.** `AppPage` (`apps/web/src/components/apps/app-page.tsx`) renders, in order: a breadcrumb; the hero (the promise in one sentence, a lead, two actions, the note line and the app's product visual); the numbered steps of the job, each with the outcome it leaves behind as a chip; the feature groups (text and bullets on one side, a fragment of the real product on the other, alternating); "coming soon" when there is something to say; what Vy does here and does not do; who it is for; the FAQ; the call to action. It is server-rendered with no client JavaScript of its own. An app supplies its copy as `AppPageCopy` (`apps/web/src/content/app-page.ts`: `<app>-vi.ts`, with `<app>-en.ts` typed from it so a missing English string fails typecheck), its hero and one visual per feature group (`components/apps/<app>-visuals.tsx`) and `<app>-page.tsx`.

**The call to action.** The two actions are "self-host" (the `#tu-host` anchor of the home page) and "sign in". The line under the hero names what is true about where the app runs: an app that is not on Ludy Cloud yet says "Ludy Engage is in the self-hosted edition. On Ludy Cloud: coming soon." ("Ludy Engage có trong bản tự cài đặt. Trên Ludy Cloud: sắp ra mắt."). Every app page uses this line, with the app's own name. It names no plan, tier or price (Frontend PO ruling, 2026-11-01), and the page names no feature that is not built: the FAQ does not answer for work that does not exist.

**The claim table.** Every claim on an app page is backed by a merged PR and a code path on `main`, and the PR that adds or changes the page carries a table of them (claim, PR numbers, code path), checked by a reviewer with fresh context against the code. What is not yet accepted is stated plainly on the page, not implied: an export the tax authority's or an accounting package's own software has not yet been seen to take, a table of due dates no accountant has confirmed, statements that are drafts. Planned work appears only under the "coming soon" strip, labelled as such. As everywhere (6.2): no price, customer, logo, statistic or testimonial, and example data is fictional and marked "Dữ liệu mẫu" once per fragment.

**Checked in CI.** `app-pages.test.ts` (registry, routes, sitemap, titles, copy in step, no dash or hype word), `content-language.test.ts` and `a11y.spec.ts` (English pages hold no Vietnamese, axe at 360px and desktop in both themes) and `perf.spec.ts` (the budget of 6.3).

### 6.5 Language and addresses

Both languages share one URL per page (`/`, `/cong-tac`, `/ke-toan`, `/engage`, `/nhan-su`, `/esign`, `/privacy`); the address never carries a language ([#2360](https://github.com/DOS/Ludy/issues/2360), owner request 2026-11-02). The pages stay static, one tree per language, and `apps/web/src/proxy.ts` (the file Next.js 16 calls `proxy`, the former middleware) picks the tree for each request with the rules in `apps/web/src/lib/language.ts`:

1. The cookie `ludy-lang` (`vi` or `en`, one year, `SameSite=Lax`, `Secure` on https, set only by the toggle and the old-link redirect) decides.
2. Without it, the browser's `Accept-Language` decides: the first of `vi` or `en` in its order of preference, English when it names neither, and Vietnamese when there is no header at all, an empty one or `*` (crawlers are served Vietnamese).
3. English is a rewrite to the page's `/en` route; Vietnamese is the page itself. Responses of the proxy carry `Vary: Cookie, Accept-Language`; the static page responses of Next.js set their own `Vary`, so a cache in front of the site that does not key on the cookie must be told to (on Vercel, where ludy.vn runs, the rewrite happens before the cache, so each language is cached under its own route; a self-hosted site behind a cache must key on both headers).

The language switch in the header is a plain link to the same address with `?lang=en` or `?lang=vi` (`rel="nofollow"`, no client JavaScript). The proxy sets the cookie and redirects (302) to the same address without the parameter. An old `/en...` link redirects (301) to the public address and sets the English choice, so shared links keep working. `<html lang>` and the metadata follow the language served; the canonical is the public address in both. The one `/en` path left is the English page's social preview image route, which the proxy leaves alone so the image of the language served is the one named in its meta tags. The sitemap has one entry per page and no hreflang alternates.

SEO trade-off: with one URL per page, search engines see one language, Vietnamese (a crawler sends no language), and English pages are no longer indexed as addresses of their own. English visitors reach the site from the Vietnamese result or from a link and are then served English by their browser's language or their choice. The site's first market is Vietnam (section 1), so this was accepted; if English search traffic becomes a goal, the way back is a separate English address with hreflang, which is what this change removed.

## 7. Accessibility (WCAG 2.2 AA)

- Contrast: 4.5:1 for body text, 3:1 for large text, icons and meaningful borders, in both themes. Field borders are measured: `field-border` against `background`, `card` and `popover` (`packages/ui/test/field-border-contrast.test.ts`, #2114).
- Text never sits on a pattern: on a dot-grid canvas (the landing page's org chart) a label gets the chart's own surface behind it, so its contrast is against one solid color and a dot never falls behind a letter (#1657).
- Visible `:focus-visible` ring on every interactive element, never hidden behind sticky headers or banners (2.4.11).
- Targets at least 24x24px (2.5.8); 44px on touch-first screens, and under the phone breakpoint on every screen: buttons, tabs and chips (`max-md:min-h-11`, #3588); a plain text link is raised case by case (`PHONE_TARGET`).
- Semantic landmarks and heading order; icon-only buttons have `aria-label`; tables use real `<table>` markup.
- Every screen has its own tab title "<screen> · <brand>" (the `PageHeader` title, or `ScreenTitle` where there is none), the first Tab stop of the signed-in shell is a "Skip to content" link that focuses `<main>`, and a navigation that changes the path moves the focus to the new screen's heading and names the screen in a polite live region, while a search-param change, the first load and back or forward do not move it (WCAG 2.4.1, 2.4.2, 2.4.3; #2115).
- Color is never the only signal (chips have text, charts have labels).
- Help is in the same place on every screen (3.2.6): the "Góp ý / Hỗ trợ" link.
- Respect `prefers-reduced-motion` (3.6). Light is the default theme; follow `prefers-color-scheme` only when the user picks "system".
- Test with keyboard only and with a screen reader (NVDA or VoiceOver) on the approval flow before release. The keyboard walk is automated; the screen reader walk is a person's step before general availability.

## 8. Internationalization

- Vietnamese is the default locale; English is the second (`apps/app/src/i18n/locale.ts`).
- App: `use-intl`, messages in `apps/app/src/i18n/messages/vi.ts` and `en.ts`; every visible string, including toasts, errors and aria labels, has a key in both.
- Marketing site: one public address per page for both languages (6.5), a route tree per language inside the app (`(vi)` at the public paths, `(en)` under `/en`), copy in `apps/web/src/content/vi.ts` and `en.ts` (and `<app>-vi.ts` and `<app>-en.ts` per app page); the `Dictionary` and `AppPageCopy` types keep them in step, so a missing English string fails typecheck. A page never mixes languages (no Vietnamese button in the English page); example company names and documents stay Vietnamese in both.
- Vietnamese text runs about 10 to 30 percent longer than English: layouts must not depend on English string lengths.

## 9. App engineering notes

- Routing: TanStack Router. Server state: TanStack Query through the oRPC client (`apps/app/src/lib/api.ts`); realtime invalidation comes from the SSE stream (`apps/app/src/lib/stream.ts`); the screens poll only while the stream is down.
- Every write goes through a kernel command (`Runtime.execute()`); the UI updates optimistically only where the command is idempotent and the rollback is visible.
- Modules contribute their own apps, menu groups, items and routes through their manifests (ADR-0031, `MODULE_SCREENS`); the shell keeps only how they look (`apps/app/src/lib/apps.ts`) and does not hardcode module navigation.
- **Open Hash Anchor Provider Port & Merkle Engine ([ADR-0069](docs/adr/0069-esign-open-hash-anchor-provider.md)):** any module storing SHA-256 evidence under [ADR-0013](docs/adr/0013-evidence-storage-and-integrity.md) reuses `packages/sign/src/anchor-port.ts` (re-exported from `@ludy/sign`: `HashAnchorProvider`, `NoopHashAnchorProvider`, `SandboxHashAnchorProvider`, `HttpHashAnchorProvider`, `buildMerkleTree`, `verifyMerkleProof`, `formatSafeExplorerUrl`). Open-source defaults to `none` with zero DOS dependencies (`docker compose up` stays 100% standalone); private Ludy Cloud plugs in the DOS Chain adapter through the composition root ([ADR-0030](docs/adr/0030-composition-root.md)). See [docs/guides/reusable-verification-and-anchor-components.md](docs/guides/reusable-verification-and-anchor-components.md) for exact imports, guardrails, and cross-app reuse examples.

## 10. Do not

- Gradient text, gradient buttons, purple-to-pink or purple-to-blue washes, radial glow blobs, decorative glassmorphism.
- Pill badges above headlines, tracked all-caps eyebrows above every heading, emoji icons, icon tiles over headings.
- Identical card grids, nested cards, a border plus a wide shadow on the same element, radius above 12px on containers.
- Fake browser chrome, fake metrics, fake testimonials, marquees, auto carousels, pulsing static status.
- Raw palette classes or literal colors in components; colors live in the token file.
- Fonts without the Vietnamese subset, headings tracked tighter than -0.025em, all-caps Vietnamese sentences.
- Hype copy ("siêu", "đột phá", "supercharge"), "not X but Y" slogans, em dashes.
- Heavy UI kits (Material UI, Ant Design). Build on `@ludy/ui`.
- Heavy JS animation libraries (Framer Motion, GSAP, Lottie, React Spring, `scroll-timeline-polyfill`), layout-thrashing animations (`width`/`height`/`top`/`left`), or new global `0.01ms` reduced-motion overrides.
- A claim on a marketing page with no merged PR behind it, or a planned feature named outside the "coming soon" strip.
- Shipping a screen that has not been checked at 360px, in both themes, and with the keyboard.
- Raw HTML `<details>`/`<summary>` menus in persistent navigation chrome.
- `<NativeSelect>` (`<select>`) for 2-to-4 choice shell or view toggles (Theme, Language, Board/List).
- Empty secondary sidebar panels on `app === null` routes (`Overview`, `Notifications`, `Audit`, `Personal Data`).
- Route-dependent vertical padding or height shifts on the `64px` navigation rail (`md:py-2` vs `md:py-4`).
- Relocating `AccountPopover`, search, quick-create `+`, or utility controls into different columns or screen corners depending on the active route or `railOnly` state.
- Hiding `<Logo />` on Home (`/$slug/overview`), `Notifications`, or any authenticated org screen.
- Rendering Finance tax calendars or privileged Finance/HR Home blocks by default to roles without permission for those modules.
- Stacking operational alert, intake, or reconciliation cards above primary list tabs (`InboxPage`).
- Multi-word Vietnamese `uppercase` headings (more than two words).
- Colored rounded icon tiles above headings on `apps/web` (`AppCards`, `Story`).
- Separate `"Hỏi <coworker>"` buttons, per-coworker chat drawers, or coworker chat switchers in domain apps for operational app coworkers (`Ly`, `Uy`, `Dy`, `My`, `Ty`), or uninvited AI coworker interjections or broadcasts in Ludy Chat (`Messenger`). Vy (`gm`) remains the single top-level conversational assistant and cross-app coordinator across domain apps; inside Ludy Chat (`Messenger`), operational coworkers reply only in-thread when explicitly `@mentioned` by a user through the unified `@mention` picker (owner decisions 2026-12-12 and 2026-12-28, [#13378](https://github.com/DOS/Ludy/issues/13378)).

## 11. References

Measured on 2026-10-18 from the live sites (computed styles of the hero heading and primary buttons):

| Site | Body / heading face | Hero heading | Primary button |
| :--- | :--- | :--- | :--- |
| Stripe | Söhne | weight 300, -0.01em | 4px radius, 44px tall |
| Raycast | Inter | weight 600 | 6px radius |
| Attio | Inter / Inter Display | 64px, weight 600, -0.02em | 10px radius, 40px tall, near-black |
| Linear | Inter Variable | weight 510, -0.022em | pill, 32px tall, near-white on dark (nav size) |
| Vercel | Geist | weight 400, -0.04em | pill (nav size) |

Sources:

- [What corner radius do modern products use for primary buttons?](https://www.lazyweb.com/research/what-button-corner-radius-is-standard), Lazyweb Research, July 2026 (514 design systems).
- [The visible tells of AI design](https://www.impeccable.style/slop), Impeccable (catalog of generated-UI patterns and alternatives).
- [10 trends creatives are so over in 2026](https://creativeboom.com/insight/10-trends-creatives-are-so-over-in-2026/), Creative Boom.
- [10 SaaS landing page trends for 2026](https://www.saasframe.io/blog/10-saas-landing-page-trends-for-2026-with-real-examples), SaaSFrame.
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/), W3C (ISO/IEC 40500:2025).
- [Designing for AI agents: 8 UX patterns that build trust in 2026](https://pub.towardsai.net/designing-for-ai-agents-8-ux-patterns-that-build-trust-in-2026-713a0c926933), Towards AI.
- [Human-in-the-loop patterns: approval, input and escalation](https://understandingdata.com/posts/human-in-the-loop-patterns/), Understanding Data.
- [Web typography trends 2026](https://madegooddesigns.com/web-typography-trends-2026/), Made Good Designs.

Internal reuse guides and ADRs:

- [Reusable Verification, Hash Anchor, and Calm Workspace Components](docs/guides/reusable-verification-and-anchor-components.md) (cross-app engineering guide for Accounting, HRM, Projects, Notes/Meetings, CRM/Marketing, and eSign).
- [ADR-0069: Open Hash Anchor Provider Interface (OSS) and Ludy Cloud DOS Chain Adapter](docs/adr/0069-esign-open-hash-anchor-provider.md).
- [ADR-0013: Evidence Storage and Integrity](docs/adr/0013-evidence-storage-and-integrity.md).
