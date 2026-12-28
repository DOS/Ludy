# Ludy Messenger and App Rail: Master Specification

> **Status: Accepted (Owner Decision 2026-12-16; amended 2026-12-28 for unified `@mention` in Messenger, #13378).** Date: 2026-12-16. Issue: #9274. Line: `line:platform`, `priority:P1`.
>
> Builds on [DESIGN.md](../../DESIGN.md) (Section 1.1 AI coworker & unified Chat `@mention` policy & navigation architecture), [scope.md](../product/scope.md) (OPC/SME AI-first gate), and ADR-0055 (Desktop Client). Vietnamese version: [ludy-messenger-and-rail.vi.md](ludy-messenger-and-rail.vi.md).

---

## 1. Goal, OPC/SME Fit, and Non-Goals

### 1.1 Product Goal
To unify the fragmented Ludy experience into a cohesive, Lark-style daily workspace powered by an AI-Native core. We will replace the legacy top-left app switcher with a persistent vertical App Rail for 1-click switching, introduce Ludy Messenger for deep business integration, establish an Always-on Vy Workspace Channel, and package it all in a native-feeling Desktop Client (`apps/desktop`).

### 1.2 OPC/SME AI-First Scope Gate

| Gate | Requirement | How this passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Unifies daily communication, approvals, and context switching for small teams. |
| **2. Smallest useful slice** | One person can use it with defaults | A 1-person org sees Vy and the coworker approval feed with zero clutter; Messenger scales as the team grows. |
| **3. AI part named** | AI coworker action per screen | Vy is the single persistent top-level AI coworker channel; inside Messenger, users can also explicitly `@mention` hired operational coworkers (`@Ly`, `@Uy`, `@Dy`) in-thread. |
| **4. Human approval** | Person approves money, messages, spend | 1-click approval cards preserve human approval and the `Runtime.execute()` single write path. |
| **5. Proportionate security** | Tenancy, RLS, AGPL `docker compose up` | Native desktop client loads the Web SPA; realtime transport via SSE/WebSocket/Postgres LISTEN with strict `org_id` + RLS tenancy. |

### 1.3 Explicit Non-Goals
- **No Bolted-on Assistant Anti-Pattern:** NEVER open Vy or the default workspace to an empty "How can I assist you today?" screen with generic hardcoded prompt chips. NEVER bolt on separate duplicated AI menus isolated from the real business apps.
- **No Enterprise Bloat:** No complex matrix org permissions.
- **No Voice/Video Rebuild:** V1 will not build custom voice/video calling; focus is asynchronous and text-based business messaging.
- **No Iframes:** The desktop client loads the unified Web SPA directly.

---

## 2. Unified Lark-style Vertical App Rail (`apps/app` Refactor)

The legacy app switcher dropdown is replaced by a persistent vertical App Rail.

- **AI-Native Core (Vy Proactive Stream):** Vy (Everything / Proactive Stream) is the #1 top entry in the App Rail, above or alongside Messenger, never a side toy. Opening it shows live chronological context briefs, anomalies, draft previews, live Ludy business records (vouchers, deals, eSign contracts), and inline interactive decision cards right inside the thread.
- **Apps:** Vy, Messenger, Collaboration, Finance, CRM, Marketing, eSign, HRM, Analytics.
- **Interactions:** 1-click switching between apps.
- **Badging:** Unified unread and attention badges on the rail icons.
- **Modes:** Supports compact and collapsed rail modes for focus.
- **Mobile:** Responsive mobile layout translates the rail to a bottom navigation bar or a drawer.

---

## 3. Always-on Vy Workspace & Unified Right-Hand Rail

Following `DESIGN.md` Section 1.1 (updated 2026-12-28, #13378), Vy remains the single top-level conversational Q&A assistant and cross-app coordinator across domain apps (while Ludy Messenger also supports explicit in-thread `@mention` dispatch to hired operational coworkers).

- **Unified Right-Hand "Tasks & Activity" Rail:** Merges tasks and activity streams.
  - **Statuses & Filters:** "All", "Needs input" (red), "Ready for review" (green for autonomous drafts already prepared by Ly, Dy, Uy, Ky), "Suggested" (with 1-click "Start"), and "Tracking" (scheduled background watches).
  - **Transparent Task Detail View:** Clicking any suggested/drafted task shows the exact Ludy source records read, a concrete step-by-step plan (1 -> 2 -> 3), and a single "Start Task" or "Approve" action with zero black-box magic.
- **Persistent Background Watches / Space Threads:** Support org/app-scoped proactive watch streams with live unread/attention dots (e.g., cashflow/AR anomalies, expiring contracts, ad spend drift) that run continuously in the background and only raise "Needs input" or "Ready for review" when human judgment is genuinely needed.

---

## 4. Ludy Messenger Module (Deep Business Integration)

Messenger is natively AI-woven, following `DESIGN.md` Section 1.1 (updated 2026-12-28, #13378): domain apps stay uncluttered without per-coworker chat drawers, while inside Messenger users can `@mention` any human teammate or AI coworker (`@Vy`, `@Ly`, `@Uy`, `@Dy`) from one unified picker.

- **Structure:** Org-wide, department, and project channels, plus Direct Messages (DMs).
- **Deep Linking:** Object-linked threads attach live Finance vouchers, CRM deals, eSign envelopes, and Tasks as interactive cards instead of static screenshots.
- **AI Integration:** Team channels, DMs, object-linked threads, 1-click approval cards, and unified `@mention` dispatch (`@Vy`, `@Ly`, `@Uy`, `@Dy`, plus human teammates) share the exact same kernel records and "Tasks & Activity" rail. Zero screenshot copy-pasting, zero fragmented 5-bot lists, and zero uninvited bot spam: AI coworkers NEVER self-interject or broadcast uninvited messages in channels and ONLY reply cleanly inside the message thread when explicitly `@mentioned` (R0/R1 internal actions auto-run with trace; R2/R3 money/external-send/spend actions post inline Proposal Approval Cards for 1-click human approval; unhired/disabled coworkers reply cleanly without spending tokens). Vy remains the single top-level conversational assistant and cross-app coordinator across domain apps.
- **Tenancy & Transport:** Strict `org_id` and RLS isolation. Realtime transport uses SSE/WebSocket over Postgres LISTEN or outbox pattern.
- **Defaults:** 1-person orgs default to a streamlined view (Vy + feed).
- **Mobile:** Mobile push notification plan via `apps/mobile`.

---

## 5. Desktop Client Packaging (`apps/desktop`)

The `apps/desktop` Electron shell provides a native OS experience:
- **Core:** Loads the unified Web SPA directly (zero iframes).
- **Notifications:** OS native notifications for Messenger and alerts.
- **Badging:** Dock and tray unread badges.
- **Shortcuts:** Global OS shortcuts (e.g., Quick capture, search).
- **Auth:** PKCE OS-keystore authentication.
- **Updates:** Signed auto-updates.

---

## 6. Phased Delivery Roadmap

```mermaid
flowchart TD
    Phase1["Phase 1: Foundation (Post-Public Beta)"] --> Phase2["Phase 2: Messenger Core"]
    Phase2 --> Phase3["Phase 3: Polish & Mobile"]

    subgraph Phase1
        A["App Rail"]
        B["Full-screen Vy Workspace"]
        C["Desktop Shell (`apps/desktop`)"]
    end

    subgraph Phase2
        D["Channels & DMs"]
        E["Object-linked Threads"]
        F["Approval Cards & Unified `@mention` (`@Vy`, `@Ly`, `@Uy`, `@Dy`)"]
    end

    subgraph Phase3
        G["Mobile Push (`apps/mobile`)"]
        H["Advanced Search & Attachments"]
    end
```