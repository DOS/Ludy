-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Flows Slice 2 (#13534, Refs #13365, docs/plan/ludy-flows.md §§5-9):
--   1. Registers pg-boss queues for isolated metered AI steps (automation-flow-ai),
--      bounded cross-org scheduled sweeps (automation-flow-schedule), and 90-day
--      run retention sweeps (automation-flow-retention).
--   2. Adds worker-only SECURITY DEFINER helper ludy_kernel.automation_scheduled_flows_list
--      for fair cross-org round-robin listing of enabled schedule flows (IDs only, zero PII).
--   3. Restates ludy_kernel.approval_command_policy and ludy_kernel.approval_command_live
--      verbatim from 20270612070000_ludy_kernel_approval_policy_vy_ly_dispatch.sql, adding
--      finance.einvoice_draft.create_approved (EINVOICE live four-eyes) and
--      finance.payment_reminder.send_approved (ENGAGE live four-eyes) in parity with
--      packages/kernel/src/approval.ts (APPROVAL_POLICY_VERSION = 56).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. pg-boss queue registration
-- ============================================================================
-- migration-lint: cross-module #13534: Ludy Flows Slice 2 registers AI, schedule, and retention queues in ludy_jobs
SELECT ludy_jobs.create_queue('automation-flow-ai', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('automation-flow-schedule', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('automation-flow-retention', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 2. Fair sweep cursor column + worker-only SECURITY DEFINER scheduled flow listing & stale-run recovery
-- ============================================================================
ALTER TABLE ludy_kernel.automation_flow
  ADD COLUMN IF NOT EXISTS last_swept_at TIMESTAMPTZ;

-- Read-only fair listing of enabled scheduled flows:
-- 1) Selects schedule.cron flows not yet swept in the current UTC hour so cron flows evaluated
--    once in the current hour step aside for remaining cron flows and non-cron sweeps.
-- 2) Reserves at least half of p_limit for non-cron scheduled flows (overdue, stale-deal,
--    expiring-envelope) when both classes are present, while letting either class use unused
--    slots up to p_limit so neither class can starve the other across tenants.
-- 3) Each flow's last_swept_at is stamped ONLY after kernel.flow.schedule_candidates evaluates
--    it with available org capacity.
CREATE OR REPLACE FUNCTION ludy_kernel.automation_scheduled_flows_list(p_limit integer DEFAULT 200)
RETURNS TABLE(org_id uuid, flow_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'AUTOMATION_SCHEDULED_FLOWS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'AUTOMATION_SCHEDULED_FLOWS_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    WITH cron_due AS (
      SELECT
        f.org_id,
        f.id AS flow_id,
        pg_catalog.row_number() OVER (
          PARTITION BY f.org_id
          ORDER BY COALESCE(f.last_swept_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, f.id
        ) AS org_rank,
        COALESCE(f.last_swept_at, '1970-01-01T00:00:00Z'::timestamptz) AS last_swept
      FROM ludy_kernel.automation_flow f
      WHERE f.status = 'enabled'
        AND f.trigger_type = 'schedule'
        AND f.trigger_event = 'schedule.cron'
        AND (f.last_swept_at IS NULL OR f.last_swept_at < pg_catalog.date_trunc('hour', pg_catalog.now()))
    ),
    cron_ordered AS (
      SELECT
        c.org_id,
        c.flow_id,
        pg_catalog.row_number() OVER (
          ORDER BY c.org_rank ASC, c.last_swept ASC, c.org_id, c.flow_id
        ) AS seq
      FROM cron_due c
    ),
    other_flows AS (
      SELECT
        f.org_id,
        f.id AS flow_id,
        pg_catalog.row_number() OVER (
          PARTITION BY f.org_id
          ORDER BY COALESCE(f.last_swept_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, f.id
        ) AS org_rank,
        COALESCE(f.last_swept_at, '1970-01-01T00:00:00Z'::timestamptz) AS last_swept
      FROM ludy_kernel.automation_flow f
      WHERE f.status = 'enabled'
        AND f.trigger_type = 'schedule'
        AND f.trigger_event <> 'schedule.cron'
    ),
    other_ordered AS (
      SELECT
        o.org_id,
        o.flow_id,
        pg_catalog.row_number() OVER (
          ORDER BY o.org_rank ASC, o.last_swept ASC, o.org_id, o.flow_id
        ) AS seq
      FROM other_flows o
    ),
    counts AS (
      SELECT
        (SELECT pg_catalog.count(*)::integer FROM cron_ordered) AS cron_total,
        (SELECT pg_catalog.count(*)::integer FROM other_ordered) AS other_total
    ),
    quotas AS (
      SELECT
        LEAST(
          c.cron_total,
          GREATEST((p_limit + 1) / 2, p_limit - c.other_total)
        ) AS cron_limit,
        LEAST(
          c.other_total,
          p_limit - LEAST(c.cron_total, GREATEST((p_limit + 1) / 2, p_limit - c.other_total))
        ) AS other_limit
      FROM counts c
    ),
    selected AS (
      SELECT c.org_id, c.flow_id, 0 AS bucket, c.seq
      FROM cron_ordered c
      CROSS JOIN quotas q
      WHERE c.seq <= q.cron_limit
      UNION ALL
      SELECT o.org_id, o.flow_id, 1 AS bucket, o.seq
      FROM other_ordered o
      CROSS JOIN quotas q
      WHERE o.seq <= q.other_limit
    )
    SELECT s.org_id, s.flow_id
    FROM selected s
    ORDER BY s.bucket ASC, s.seq ASC
    LIMIT p_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.automation_scheduled_flows_list(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.automation_scheduled_flows_list(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.automation_scheduled_flows_list(integer) TO ludy_worker;

-- Extend worker-only retention sweep to also finalize orphaned non-terminal runs
-- (queued, running, waiting_ai) whose lease/update is stale by > 1 hour so abandoned
-- runs never remain non-terminal permanently or escape 90-day retention.
CREATE OR REPLACE FUNCTION ludy_kernel.automation_flow_run_prune(p_older_than_days integer DEFAULT 90, p_limit integer DEFAULT 500)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'AUTOMATION_FLOW_RUN_PRUNE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_older_than_days IS NULL OR p_older_than_days NOT BETWEEN 30 AND 3650
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'AUTOMATION_FLOW_RUN_PRUNE_INVALID' USING ERRCODE = '22023';
  END IF;
  UPDATE ludy_kernel.automation_flow_run t
  SET status = 'failed',
      reason_code = 'LEASE_EXPIRED',
      lease_expires_at = NULL,
      updated_at = pg_catalog.now(),
      finished_at = pg_catalog.now()
  WHERE t.ctid = ANY (ARRAY(
    SELECT o.ctid
    FROM ludy_kernel.automation_flow_run o
    WHERE o.status IN ('queued', 'running', 'waiting_ai')
      AND (
        (o.lease_expires_at IS NOT NULL AND o.lease_expires_at < pg_catalog.now() - interval '1 hour')
        OR (o.lease_expires_at IS NULL AND o.updated_at < pg_catalog.now() - interval '1 hour')
      )
    LIMIT p_limit
  ));
  DELETE FROM ludy_kernel.automation_flow_run t
  WHERE t.ctid = ANY (ARRAY(
    SELECT o.ctid
    FROM ludy_kernel.automation_flow_run o
    WHERE o.status IN ('succeeded', 'partial', 'waiting_approval', 'skipped', 'failed', 'blocked')
      AND COALESCE(o.finished_at, o.started_at) < pg_catalog.now() - pg_catalog.make_interval(days => p_older_than_days)
    LIMIT p_limit
  ));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.automation_flow_run_prune(integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.automation_flow_run_prune(integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.automation_flow_run_prune(integer, integer) TO ludy_worker;

-- ============================================================================
-- 3. Restate approval_command_policy and approval_command_live (APPROVAL_POLICY_VERSION = 56)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record',
                         'finance.advance_request.approve', 'finance.advance_request.refund_approve', 'finance.expense_claim.approve') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.autopilot.policy_activate', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.einvoice_draft.create_approved', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                         'kernel.coworker.messenger_action_approved',
                         'finance.vy_ly.draft_acknowledge',
                         'finance.payment_reminder.send_approved',
                         'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved',
                         'crm.sales_order.confirm_approved',
                         'crm.event_type.create_approved',
                         'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                         'crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved', 'crm.booking.zns_remind_approved',
                         'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                         'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved', 'crm.custom_field.fill_approved',
                         'crm.retainer.renewal_approve', 'crm.service_pack.send_renewal_approved', 'crm.group_session.send_waitlist_offer_approved', 'crm.gift_card.send_expiry_reminder_approved', 'crm.affiliate.send_settlement_notice_approved', 'crm.lifecycle.send_reminder_approved',
                         'crm.restock_waitlist.send_notice_approved',
                         'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                         'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                         'email.sequence.create_approved', 'email.sequence.pause_approved', 'email.campaign.pause_approved',
                         'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved',
                         'ads.conversion.destination_action_approved') AS is_engage
  )
  SELECT CASE WHEN k.is_ledger OR k.is_ads OR k.is_einvoice OR k.is_engage THEN ARRAY['owner', 'admin']::text[] ELSE ARRAY[]::text[] END,
         CASE WHEN k.is_ledger THEN 'finance.proposal.approve' END,
         true,
         k.is_ledger
  FROM kind k
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_policy(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_live(p_command text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.autopilot.policy_activate', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.einvoice_draft.create_approved', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                       'kernel.coworker.messenger_action_approved',
                       'finance.vy_ly.draft_acknowledge',
                       'finance.payment_reminder.send_approved',
                       'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved',
                       'crm.sales_order.confirm_approved',
                       'crm.event_type.create_approved',
                       'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                       'crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved', 'crm.booking.zns_remind_approved',
                       'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                       'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved', 'crm.custom_field.fill_approved',
                       'crm.retainer.renewal_approve', 'crm.service_pack.send_renewal_approved', 'crm.group_session.send_waitlist_offer_approved', 'crm.gift_card.send_expiry_reminder_approved', 'crm.affiliate.send_settlement_notice_approved', 'crm.lifecycle.send_reminder_approved',
                       'crm.restock_waitlist.send_notice_approved',
                       'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                       'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                       'email.sequence.create_approved', 'email.sequence.pause_approved', 'email.campaign.pause_approved',
                       'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved',
                       'ads.conversion.destination_action_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
