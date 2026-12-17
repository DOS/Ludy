## Goal
Implement Phase 1 Slice B of the Ludy Super-App specification (docs/plan/ludy-messenger-and-rail.md §3, #9274): build the dedicated full-screen AI-Native Vy Proactive Workspace route (`/vy`) combining live chronological context briefs, inline 1-click approval/decision cards, and a unified Tasks & Activity rail with transparent 3-step task details.

Refs #9507

## Acceptance
- **Correctness**: The `/vy` route is built with the Tasks & Activity rail and Task Detail modal. Handlers properly manage interaction, state and View Transitions. Dead code and state update bugs reported by the pre-PR reviewer are fixed.
- **Security & Authorization**: No changes to authorization models. Operations simulate `Runtime.execute()`.
- **Tenancy**: The components use standard org scoped routes and reset state naturally when navigating.
- **Money**: N/A for this UI layout slice.
- **Performance**: Used React 19 best practices, `flushSync` for transitions, and CSS container queries (`@container-type:inline-size`), avoiding `useEffect` waterfalls. Motion respects `prefers-reduced-motion`.
- **Accessibility**: UI follows semantic HTML and provides proper attributes/labels for interactive elements (such as aria-labels and labels for the composer).
