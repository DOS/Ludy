-- SPDX-License-Identifier: AGPL-3.0-only
-- Close the four org mail tables (mail_message, mail_event, mail_suppression, inbound_message)
-- to the sealed `member_vy` context (#5540, ADR-0049 / PR #5536 follow-up).
--
-- Background member_vy runs operate on untrusted/tainted org data and already have
-- today_mail, ludy_social.notification_mail_off, and conversation-reply mail_message
-- rows closed to them; none of the member_vy commands, queries, or worker jobs read
-- any of these four tables.
--
-- Mirrors `briefing_sealed_closed` (20270330050000) with one restrictive FOR ALL TO
-- ludy_tenant policy (`member_vy_sealed_closed`) per table checking
-- `((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy'`.
-- Reply-row restriction (`mail_message_conversation_reply`), MCP closure (`mcp_sealed_closed*`),
-- `member_briefing` closure (`briefing_sealed_closed`), person access, and `org_chart`
-- agent access stay unchanged.
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_kernel.inbound_message;
CREATE POLICY member_vy_sealed_closed ON ludy_kernel.inbound_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_kernel.mail_event;
CREATE POLICY member_vy_sealed_closed ON ludy_kernel.mail_event AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_kernel.mail_message;
CREATE POLICY member_vy_sealed_closed ON ludy_kernel.mail_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_kernel.mail_suppression;
CREATE POLICY member_vy_sealed_closed ON ludy_kernel.mail_suppression AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
