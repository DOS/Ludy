# Wave 30 UI/UX Research: Lightweight Web Animations

**Issue**: [#9851](https://github.com/DOS/Ludy/issues/9851)
**Plan Link**: AGENTS.md (Task assigned via Wave 30 milestone logic)

## Objective
Establish a strategy for implementing modern, lightweight web animations in our React/Next.js/Tailwind stack, balancing performance with UX quality.

## Findings

In modern UI development (2026), the ideal approach is a layered strategy that uses the right tool for the right job, minimizing JavaScript bundle size while maximizing visual fidelity.

### 1. CSS & Tailwind CSS (The Foundation)
*   **Best for:** Micro-interactions (hover states, simple fades), loading spinners, skeleton shimmers, and basic visibility toggles.
*   **Pros:** Zero JavaScript bundle weight. Runs on the browser's compositor thread (highly performant).
*   **Cons:** Poor interruptibility and difficult to manage for complex, state-driven animations.
*   **Recommendation:** Use Tailwind for ~80% of our standard interactive elements (buttons, links, simple dropdowns).

### 2. View Transitions API (The Standard for Navigation)
*   **Best for:** Route navigations, list reordering, and shared-element morphs (e.g., expanding a card to a detail view).
*   **Pros:** Native browser feature (0 KB bundle). Handles complex layout changes naturally. Supported in React 19 / Next.js.
*   **Cons:** Not meant for gesture-driven interactions or spring physics.
*   **Recommendation:** Use View Transitions API for high-level page navigations within the Next.js App Router and list filtering/sorting.

### 3. Framer Motion (The Power Tool)
*   **Best for:** Gesture-driven interfaces (drag, pan), complex orchestrated sequences, exit animations (`AnimatePresence`), and spring physics.
*   **Pros:** Highly declarative, industry-standard for complex React animations, excellent interruptibility.
*   **Cons:** Adds ~30 KB (gzipped) to the bundle size and runs on the main thread.
*   **Recommendation:** Use Framer Motion *selectively* for complex components (interactive dashboards, modals, drag-and-drop features) where Tailwind and View Transitions are insufficient.

## Implementation Plan

1.  **Audit Current UI:** Identify areas where complex JS-based animations can be replaced by Tailwind or View Transitions.
2.  **Next.js Integration:** Enable and standardize View Transitions for all major route changes in our Next.js App Router.
3.  **Framer Motion Containment:** Restrict Framer Motion usage to specific, complex interactive widgets to prevent bundle bloat across the entire application.
4.  **Accessibility:** Ensure all animations respect `prefers-reduced-motion` settings.