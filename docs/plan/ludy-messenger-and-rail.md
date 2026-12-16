# Ludy Messenger and App Rail: Master Specification

> **Status: Accepted (Owner Decision 2026-12-16).** Date: 2026-12-16. Issue: #9274. Line: `line:platform`, `priority:P1`.
>
> Builds on [DESIGN.md](../../DESIGN.md) (Section 1.1 Vy-only policy & navigation architecture), [scope.md](../product/scope.md) (OPC/SME AI-first gate), and ADR-0055 (Desktop Client). Vietnamese version: [ludy-messenger-and-rail.vi.md](ludy-messenger-and-rail.vi.md).

---

## 1. Goal, OPC/SME Fit, and Non-Goals

### 1.1 Product Goal
To unify the fragmented Ludy experience into a cohesive, Lark-style daily workspace. We will replace the legacy top-left app switcher with a persistent vertical App Rail for 1-click switching, introduce Ludy Messenger for deep business integration, establish an Always-on Vy Workspace Channel, and package it all in a native-feeling Desktop Client (`apps/desktop`).

### 1.2 OPC/SME AI-First Scope Gate

| Gate | Requirement | How this passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Unifies daily communication, approvals, and context switching for small teams. |
| **2. Smallest useful slice** | One person can use it with defaults | A 1-person org sees Vy and the coworker approval feed with zero clutter; Messenger scales as the team grows. |
| **3. AI part named** | AI coworker action per screen | Vy is the single persistent AI coworker channel. |
| **4. Human approval** | Person approves money, messages, spend | 1-click approval cards preserve human approval and the `Runtime.execute()` single write path. |
| **5. Proportionate security** | Tenancy, RLS, AGPL `docker compose up` | Native desktop client loads the Web SPA; realtime transport via SSE/WebSocket/Postgres LISTEN with strict `org_id` + RLS tenancy. |

### 1.3 Explicit Non-Goals
- **No Enterprise Bloat:** No complex matrix org permissions.
- **No Voice/Video Rebuild:** V1 will not build custom voice/video calling; focus is asynchronous and text-based business messaging.
- **No Iframes:** The desktop client loads the unified Web SPA directly.

---

## 2. Unified Lark-style Vertical App Rail (`apps/app` Refactor)

The legacy app switcher dropdown is replaced by a persistent vertical App Rail.

- **Apps:** Messenger, Vy, Collaboration, Finance, CRM, Marketing, eSign, HRM, Analytics.
- **Interactions:** 1-click switching between apps.
- **Badging:** Unified unread and attention badges on the rail icons.
- **Modes:** Supports compact and collapsed rail modes for focus.
- **Mobile:** Responsive mobile layout translates the rail to a bottom navigation bar or a drawer.

---

## 3. Always-on Vy Workspace Channel

Following `DESIGN.md` Section 1.1, Vy is the ONLY user-facing conversational Q&A and task-dispatch interface.
- **Placement:** Vy sits as a persistent channel right beneath Messenger, consolidating previously fragmented multi-bot lists.
- **Features:** 
  - Proactive coworker approval feed.
  - Tasks rail ("Ready for review", "Suggested", "Scheduled").
  - `@Vy` invocation inside team channels to bring Vy into human conversations.

---

## 4. Ludy Messenger Module (Deep Business Integration)

- **Structure:** Org-wide, department, and project channels, plus Direct Messages (DMs).
- **Deep Linking:** Object-linked threads attach live Finance vouchers, CRM deals, eSign envelopes, and Tasks as interactive cards instead of static screenshots.
- **Approvals:** 1-click approval cards embedded directly in chat, executing via `Runtime.execute()` to preserve the single write path.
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
        F["Approval Cards & `@Vy`"]
    end

    subgraph Phase3
        G["Mobile Push (`apps/mobile`)"]
        H["Advanced Search & Attachments"]
    end
```
