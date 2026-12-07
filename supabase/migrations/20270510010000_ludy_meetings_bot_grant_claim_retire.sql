-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #7092 (contract step of #6080 / #6081, ADR-0052): retire ludy_meetings.bot_grant_claim(text, uuid). It was the worker login's first claim of a capture grant (#6080). The grant is spent by
-- ludy_meetings.bot_grant_exchange (#6081, the API login) and nothing calls the claim any more: the doorbell path (#6419) starts a bot session by meetings.bot.start and the exchange, never by the worker.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- ludy:contract adr=0052
DROP FUNCTION IF EXISTS ludy_meetings.bot_grant_claim(text, uuid);
