-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel calendar write-back (#13427): allow 'pending' state on ludy_kernel.calendar_event_link so outbound
-- write-back persists deterministic external event intent before calling the external provider, enabling reliable
-- remote deletion if the worker crashes before link.record and the user disables sync_external or cancels the event.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.calendar_event_link DROP CONSTRAINT IF EXISTS calendar_event_link_state_check;
ALTER TABLE ludy_kernel.calendar_event_link ADD CONSTRAINT calendar_event_link_state_check
  CHECK (state IN ('pending', 'written', 'removed', 'error')) NOT VALID;
ALTER TABLE ludy_kernel.calendar_event_link VALIDATE CONSTRAINT calendar_event_link_state_check;
