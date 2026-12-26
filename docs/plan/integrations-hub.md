<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Integrations & Apps 3-Pillar Roadmap

- **Status:** Approved direction (Owner decision 2026-12-22)
- **Builds on:** [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), [Ludy Cloud x DOS Claw](ludy-cloud-dos-claw.md)

## Overview

Ludy follows a 3-pillar Slack/Lark-style Integrations & Apps architecture while keeping the open-core AGPL deployment 100% standalone (`docker compose up` with zero DOS Cloud dependencies):

1. **Pillar 1 - Unified Integrations Hub & 1-Click DOS Claw Connectors Bridge ([#11756](https://github.com/DOS/Ludy/issues/11756)):**
   - Single categorized Integrations Hub (`/{org}/settings/integrations`, discoverable from Settings -> Kết nối and Ctrl+K) surfacing live connection status and 1-click configuration across all native Ludy integrations (Communication, Calendar & Meetings, Social & Ads, Commerce, Finance & Payments, Developer, AI & MCP).
   - Vendor-neutral `ExternalAgentConnectorsPort` + RFC 7523 ES256 HTTP bridge (`AGENT_GATEWAY_URL`, off by default in self-host mode) letting org owners/admins connect and disconnect DOS Claw OAuth connectors (Google Workspace, Slack, Lark, Meta, WordPress, HubSpot, MISA, etc.) for Vy (`gm`) with zero Go connector code duplicated into AGPL open core.
   - All connector state changes run through `Runtime.execute()` with `owner`/`admin` authorization, `org_id` tenancy, and `ludy_kernel.audit_event` records. Vy invocations stay governed by the AI budget meter and human-approval gates; core Ludy works with AI off.
2. **Pillar 2 - Outbound Webhooks & Event Subscriptions (upcoming):**
   - Unified org-wide signed outbound webhooks with event topic subscriptions, delivery logs, retries, and replay.
3. **Pillar 3 - App Marketplace, Custom OAuth Apps & Slash/Workflow Extensions (upcoming):**
   - Scoped third-party app manifests, install consent screens, and workflow triggers built on top of Ludy's OAuth 2.1 + MCP + `Runtime.execute()` boundary.
