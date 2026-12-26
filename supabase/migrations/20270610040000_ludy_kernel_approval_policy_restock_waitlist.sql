-- SPDX-License-Identifier: AGPL-3.0-only
-- Approval policy, MCP proposal catalog, PDPL erasure, and zero-PII wake registration for
-- Time-Boxed Flash Sales, Limited-Quantity Drops, and Restock Waitlist Alerts (Issue #12849, Wave I5):
--   1. Restates `ludy_kernel.approval_command_policy` and `ludy_kernel.approval_command_live` whole from
--      `20270609190000_ludy_kernel_approval_policy_lifecycle_reminder.sql`, adding
--      `'crm.restock_waitlist.send_notice_approved'` as an Engage twin (owner or admin, four-eyes with
--      one-person path P10, fresh second factor P11, live: queues one grounded back-in-stock email notice
--      via `crm.restock_waitlist.send_notice` as the approver).
--      Kept equal to `packages/kernel/src/approval.ts` (`APPROVAL_POLICY_VERSION = 53`) by
--      `proposal-approve-gate.db.test.ts`.
--   2. Registers `'crm.restock_waitlist.send_notice_approved'` in `ludy_kernel.mcp_proposal_command`
--      (`ludy.engage.write`, `crm.restock_waitlist_notice_send`, `ADR-0051`).
--   3. Restates `ludy_kernel.engage_proposal_erase_gone()` adding `'crm.restock_waitlist.send_notice_approved'`
--      so PDPL erasure of a party blanks payloads and rejects pending restock notice proposals.
--   4. Registers zero-PII Dy wake type `'engage.catalog_restocked'` in `ludy_kernel.mcp_wake_event_type`
--      (ids and restocked_on date only; no plain count in wake body).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record',
                         'finance.advance_request.approve', 'finance.advance_request.refund_approve', 'finance.expense_claim.approve') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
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
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved') AS is_engage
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
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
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
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

INSERT INTO ludy_kernel.mcp_proposal_command (command, scope, kind, adr) VALUES
  ('crm.restock_waitlist.send_notice_approved', 'ludy.engage.write', 'crm.restock_waitlist_notice_send', 'ADR-0051')
ON CONFLICT (command) DO UPDATE SET scope = EXCLUDED.scope, kind = EXCLUDED.kind, adr = EXCLUDED.adr;

-- Restate ludy_kernel.engage_proposal_erase_gone() whole from 20270609190000_ludy_kernel_approval_policy_lifecycle_reminder.sql,
-- adding 'crm.restock_waitlist.send_notice_approved' so PDPL erasure of a waitlist contact blanks payloads
-- and rejects pending restock notice proposals.
-- migration-lint: cross-module #12849 restate engage_proposal_erase_gone carrying forward #12847 affiliate_partner and #12846 lifecycle_reminder, adding crm.restock_waitlist.send_notice_approved across ludy_crm.restock_waitlist
CREATE OR REPLACE FUNCTION ludy_kernel.engage_proposal_erase_gone() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := CASE WHEN ludy_kernel.ctx_actor_type() = 'user' THEN ludy_kernel.ctx_user_id() END;
  v_n integer;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'ENGAGE_ERASE_NO_ORG' USING ERRCODE = '42501';
  END IF;
  IF NOT (v_actor = 'system'
          OR (v_actor = 'user' AND v_user IS NOT NULL
              AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')))) THEN
    RAISE EXCEPTION 'ENGAGE_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  WITH orphan AS (
    SELECT p.id, p.status AS was, p.command,
           (CASE WHEN p.command IN ('crm.booking.create_approved', 'email.contact.invite_approved', 'kernel.party.fill_contact_approved', 'crm.sales_order.create_direct_approved')
                      AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.party pt0
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE pt0.org_id = v_org AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command = 'crm.lifecycle.send_reminder_approved'
                      AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.party pt0
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE pt0.org_id = v_org
                          AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid
                          AND pt.erased_at IS NULL
                          AND NOT (
                            pt.kind = 'person'
                            AND pt.email IS NULL
                            AND pt.phone IS NULL
                            AND pt.address IS NULL
                            AND pt.tax_code IS NULL
                            AND pt.job_title IS NULL
                            AND pt.website IS NULL
                            AND EXISTS (
                              SELECT 1 FROM ludy_kernel.contact_point cp
                              WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                            )
                            AND NOT EXISTS (
                              SELECT 1 FROM ludy_kernel.contact_point cp
                              WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                            )
                          )
                      )
                 THEN true
                 WHEN p.command = 'crm.retainer.renewal_approve'
                      AND (
                        (pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                         AND NOT EXISTS (
                           SELECT 1 FROM ludy_kernel.party pt0
                           INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                           WHERE pt0.org_id = v_org
                             AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid
                             AND pt.erased_at IS NULL
                             AND NOT (
                               pt.kind = 'person'
                               AND pt.email IS NULL
                               AND pt.phone IS NULL
                               AND pt.address IS NULL
                               AND pt.tax_code IS NULL
                               AND pt.job_title IS NULL
                               AND pt.website IS NULL
                               AND EXISTS (
                                 SELECT 1 FROM ludy_kernel.contact_point cp
                                 WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                               )
                               AND NOT EXISTS (
                                 SELECT 1 FROM ludy_kernel.contact_point cp
                                 WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                               )
                             )
                         ))
                        OR (pg_catalog.lower(p.payload ->> 'renewalDealId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                            AND NOT EXISTS (
                              SELECT 1 FROM ludy_crm.deal d
                              LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = d.org_id AND pt0.id = d.party_id
                              LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                              WHERE d.org_id = v_org AND d.id = (pg_catalog.lower(p.payload ->> 'renewalDealId'))::uuid
                                AND (
                                  d.party_id IS NULL
                                  OR (
                                    pt.erased_at IS NULL
                                    AND NOT (
                                      pt.kind = 'person'
                                      AND pt.email IS NULL
                                      AND pt.phone IS NULL
                                      AND pt.address IS NULL
                                      AND pt.tax_code IS NULL
                                      AND pt.job_title IS NULL
                                      AND pt.website IS NULL
                                      AND EXISTS (
                                        SELECT 1 FROM ludy_kernel.contact_point cp
                                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                                      )
                                      AND NOT EXISTS (
                                        SELECT 1 FROM ludy_kernel.contact_point cp
                                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                                      )
                                    )
                                  )
                                )
                            ))
                      )
                 THEN true
                 WHEN p.command = 'crm.custom_field.fill_approved'
                      AND pg_catalog.lower(p.payload ->> 'entityId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN CASE
                   WHEN p.payload ->> 'entityType' IN ('contact', 'company')
                     THEN NOT EXISTS (
                       SELECT 1 FROM ludy_kernel.party pt0
                       INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                       WHERE pt0.org_id = v_org AND pt0.id = (pg_catalog.lower(p.payload ->> 'entityId'))::uuid AND pt.erased_at IS NULL
                     )
                   WHEN p.payload ->> 'entityType' = 'deal'
                     THEN NOT EXISTS (
                       SELECT 1 FROM ludy_crm.deal d
                       LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = d.org_id AND pt0.id = d.party_id
                       LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                       WHERE d.org_id = v_org AND d.id = (pg_catalog.lower(p.payload ->> 'entityId'))::uuid
                         AND (d.party_id IS NULL OR pt.erased_at IS NULL)
                     )
                   ELSE false
                 END
                 WHEN p.command IN ('crm.sales_order.send_payment_link_approved', 'crm.sales_order.confirm_approved')
                      AND pg_catalog.lower(p.payload ->> 'orderId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.sales_order o
                        INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = o.org_id AND pt0.id = o.party_id
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE o.org_id = v_org
                          AND o.id = (pg_catalog.lower(p.payload ->> 'orderId'))::uuid
                          AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command = 'crm.service_pack.send_renewal_approved'
                      AND pg_catalog.lower(p.payload ->> 'packId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.customer_service_pack sp
                        INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = sp.org_id AND pt0.id = sp.party_id
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE sp.org_id = v_org
                          AND sp.id = (pg_catalog.lower(p.payload ->> 'packId'))::uuid
                          AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command = 'crm.group_session.send_waitlist_offer_approved'
                      AND pg_catalog.lower(p.payload ->> 'registrationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.group_session_registration r
                        LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = r.org_id AND pt0.id = r.party_id
                        LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE r.org_id = v_org
                          AND r.id = (pg_catalog.lower(p.payload ->> 'registrationId'))::uuid
                          AND r.email IS NOT NULL
                          AND (r.party_id IS NULL OR pt.erased_at IS NULL)
                      )
                 THEN true
                 WHEN p.command = 'crm.gift_card.send_expiry_reminder_approved'
                      AND pg_catalog.lower(p.payload ->> 'giftCardId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.gift_card gc
                        INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = gc.org_id AND pt0.id = gc.party_id
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE gc.org_id = v_org
                          AND gc.id = (pg_catalog.lower(p.payload ->> 'giftCardId'))::uuid
                          AND gc.erased_at IS NULL
                          AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command = 'crm.affiliate.send_settlement_notice_approved'
                      AND pg_catalog.lower(p.payload ->> 'affiliatePartnerId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.affiliate_partner ap
                        INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = ap.org_id AND pt0.id = ap.party_id
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE ap.org_id = v_org
                          AND ap.id = (pg_catalog.lower(p.payload ->> 'affiliatePartnerId'))::uuid
                          AND ap.erased_at IS NULL
                          AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command = 'crm.restock_waitlist.send_notice_approved'
                      AND pg_catalog.lower(p.payload ->> 'waitlistId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      AND NOT EXISTS (
                        SELECT 1
                        FROM ludy_crm.restock_waitlist rw
                        INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = rw.org_id AND pt0.id = rw.party_id
                        INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                        WHERE rw.org_id = v_org
                          AND rw.id = (pg_catalog.lower(p.payload ->> 'waitlistId'))::uuid
                          AND rw.status <> 'erased'
                          AND pt.erased_at IS NULL
                      )
                 THEN true
                 WHEN p.command IN ('email.reply.suppress_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved')
                      AND pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN EXISTS (
                   SELECT 1
                   FROM ludy_kernel.conversation c
                   LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
                   LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = c.org_id AND pt0.id = c.party_id
                   LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                   WHERE c.org_id = v_org
                     AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid
                     AND (ci.erased_at IS NOT NULL OR pt.erased_at IS NOT NULL)
                 )
                 ELSE false END) AS party_gone
    FROM ludy_kernel.proposal p
    WHERE p.org_id = v_org
      AND p.command IN (
        'kernel.conversation.reply_approved',
        'kernel.conversation.reply_privately_approved',
        'kernel.conversation.hide_approved',
        'kernel.conversation.follow_up_approved',
        'kernel.conversation.request_info_approved',
        'kernel.party.fill_contact_approved',
        'crm.quote.accept_approved',
        'crm.sales_order.create_direct_approved',
        'crm.sales_order.send_payment_link_approved',
        'crm.sales_order.confirm_approved',
        'crm.booking.create_approved',
        'crm.booking.rebook_invite_approved',
        'crm.booking.send_deposit_reminder_approved',
        'crm.service_pack.send_renewal_approved',
        'crm.group_session.send_waitlist_offer_approved',
        'crm.gift_card.send_expiry_reminder_approved',
        'crm.affiliate.send_settlement_notice_approved',
        'crm.lifecycle.send_reminder_approved',
        'crm.restock_waitlist.send_notice_approved',
        'crm.whatsapp.template_send_approved',
        'crm.custom_field.fill_approved',
        'crm.retainer.renewal_approve',
        'email.contact.invite_approved',
        'email.reply.suppress_approved'
      )
      AND (p.payload IS DISTINCT FROM pg_catalog.jsonb_build_object('erased', true)
           OR (p.command = 'crm.retainer.renewal_approve' AND p.request_input IS NOT NULL))
      AND (CASE WHEN pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = v_org AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid)
                ELSE false END
        OR CASE WHEN pg_catalog.lower(p.payload ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = v_org AND m.id = (pg_catalog.lower(p.payload ->> 'messageId'))::uuid)
                ELSE false END
        OR CASE WHEN p.command IN ('crm.booking.create_approved', 'email.contact.invite_approved', 'kernel.party.fill_contact_approved', 'crm.sales_order.create_direct_approved')
                     AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1 FROM ludy_kernel.party pt0
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE pt0.org_id = v_org AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid AND pt.erased_at IS NULL
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.lifecycle.send_reminder_approved'
                     AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1 FROM ludy_kernel.party pt0
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE pt0.org_id = v_org
                    AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.retainer.renewal_approve'
                     AND pg_catalog.lower(p.payload ->> 'partyId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1 FROM ludy_kernel.party pt0
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE pt0.org_id = v_org
                    AND pt0.id = (pg_catalog.lower(p.payload ->> 'partyId'))::uuid
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.retainer.renewal_approve'
                     AND pg_catalog.lower(p.payload ->> 'renewalDealId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1 FROM ludy_crm.deal d
                  LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = d.org_id AND pt0.id = d.party_id
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE d.org_id = v_org AND d.id = (pg_catalog.lower(p.payload ->> 'renewalDealId'))::uuid
                    AND (
                      d.party_id IS NULL
                      OR (
                        pt.erased_at IS NULL
                        AND NOT (
                          pt.kind = 'person'
                          AND pt.email IS NULL
                          AND pt.phone IS NULL
                          AND pt.address IS NULL
                          AND pt.tax_code IS NULL
                          AND pt.job_title IS NULL
                          AND pt.website IS NULL
                          AND EXISTS (
                            SELECT 1 FROM ludy_kernel.contact_point cp
                            WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                          )
                          AND NOT EXISTS (
                            SELECT 1 FROM ludy_kernel.contact_point cp
                            WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                          )
                        )
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.custom_field.fill_approved'
                     AND pg_catalog.lower(p.payload ->> 'entityId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN CASE
                  WHEN p.payload ->> 'entityType' IN ('contact', 'company')
                    THEN NOT EXISTS (
                      SELECT 1 FROM ludy_kernel.party pt0
                      INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                      WHERE pt0.org_id = v_org
                        AND pt0.id = (pg_catalog.lower(p.payload ->> 'entityId'))::uuid
                        AND pt.erased_at IS NULL
                        AND NOT (
                          pt.kind = 'person'
                          AND pt.email IS NULL
                          AND pt.phone IS NULL
                          AND pt.address IS NULL
                          AND pt.tax_code IS NULL
                          AND pt.job_title IS NULL
                          AND pt.website IS NULL
                          AND EXISTS (
                            SELECT 1 FROM ludy_kernel.contact_point cp
                            WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                          )
                          AND NOT EXISTS (
                            SELECT 1 FROM ludy_kernel.contact_point cp
                            WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                          )
                        )
                    )
                  WHEN p.payload ->> 'entityType' = 'deal'
                    THEN NOT EXISTS (
                      SELECT 1 FROM ludy_crm.deal d
                      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = d.org_id AND pt0.id = d.party_id
                      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                      WHERE d.org_id = v_org
                        AND d.id = (pg_catalog.lower(p.payload ->> 'entityId'))::uuid
                        AND (
                          d.party_id IS NULL
                          OR (
                            pt.erased_at IS NULL
                            AND NOT (
                              pt.kind = 'person'
                              AND pt.email IS NULL
                              AND pt.phone IS NULL
                              AND pt.address IS NULL
                              AND pt.tax_code IS NULL
                              AND pt.job_title IS NULL
                              AND pt.website IS NULL
                              AND EXISTS (
                                SELECT 1 FROM ludy_kernel.contact_point cp
                                WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                              )
                              AND NOT EXISTS (
                                SELECT 1 FROM ludy_kernel.contact_point cp
                                WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                              )
                            )
                          )
                        )
                    )
                  ELSE false
                END
                ELSE false END
        OR CASE WHEN p.command IN ('crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved')
                     AND pg_catalog.lower(p.payload ->> 'bookingId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.booking b
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = b.org_id AND pt.id = b.party_id
                  WHERE b.org_id = v_org
                    AND b.id = (pg_catalog.lower(p.payload ->> 'bookingId'))::uuid
                    AND b.email IS NOT NULL
                    AND (b.party_id IS NULL OR pt.erased_at IS NULL)
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.service_pack.send_renewal_approved'
                     AND pg_catalog.lower(p.payload ->> 'packId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.customer_service_pack sp
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = sp.org_id AND pt0.id = sp.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE sp.org_id = v_org
                    AND sp.id = (pg_catalog.lower(p.payload ->> 'packId'))::uuid
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.group_session.send_waitlist_offer_approved'
                     AND pg_catalog.lower(p.payload ->> 'registrationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.group_session_registration r
                  LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = r.org_id AND pt0.id = r.party_id
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE r.org_id = v_org
                    AND r.id = (pg_catalog.lower(p.payload ->> 'registrationId'))::uuid
                    AND r.email IS NOT NULL
                    AND (r.party_id IS NULL OR pt.erased_at IS NULL)
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.gift_card.send_expiry_reminder_approved'
                     AND pg_catalog.lower(p.payload ->> 'giftCardId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.gift_card gc
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = gc.org_id AND pt0.id = gc.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE gc.org_id = v_org
                    AND gc.id = (pg_catalog.lower(p.payload ->> 'giftCardId'))::uuid
                    AND gc.erased_at IS NULL
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.affiliate.send_settlement_notice_approved'
                     AND pg_catalog.lower(p.payload ->> 'affiliatePartnerId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.affiliate_partner ap
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = ap.org_id AND pt0.id = ap.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE ap.org_id = v_org
                    AND ap.id = (pg_catalog.lower(p.payload ->> 'affiliatePartnerId'))::uuid
                    AND ap.erased_at IS NULL
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.restock_waitlist.send_notice_approved'
                     AND pg_catalog.lower(p.payload ->> 'waitlistId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.restock_waitlist rw
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = rw.org_id AND pt0.id = rw.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE rw.org_id = v_org
                    AND rw.id = (pg_catalog.lower(p.payload ->> 'waitlistId'))::uuid
                    AND rw.status <> 'erased'
                    AND pt.erased_at IS NULL
                    AND NOT (
                      pt.kind = 'person'
                      AND pt.email IS NULL
                      AND pt.phone IS NULL
                      AND pt.address IS NULL
                      AND pt.tax_code IS NULL
                      AND pt.job_title IS NULL
                      AND pt.website IS NULL
                      AND EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NOT NULL
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ludy_kernel.contact_point cp
                        WHERE cp.org_id = pt.org_id AND cp.party_id = pt.id AND cp.erased_at IS NULL
                      )
                    )
                )
                ELSE false END
        OR CASE WHEN p.command = 'crm.whatsapp.template_send_approved'
                     AND pg_catalog.lower(p.payload ->> 'bookingId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.booking b
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = b.org_id AND pt0.id = b.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE b.org_id = v_org
                    AND b.id = (pg_catalog.lower(p.payload ->> 'bookingId'))::uuid
                    AND pt.erased_at IS NULL
                )
                ELSE false END
        OR CASE WHEN p.command IN ('crm.whatsapp.template_send_approved', 'crm.sales_order.send_payment_link_approved', 'crm.sales_order.confirm_approved')
                     AND pg_catalog.lower(p.payload ->> 'orderId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.sales_order o
                  INNER JOIN ludy_kernel.party pt0 ON pt0.org_id = o.org_id AND pt0.id = o.party_id
                  INNER JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE o.org_id = v_org
                    AND o.id = (pg_catalog.lower(p.payload ->> 'orderId'))::uuid
                    AND pt.erased_at IS NULL
                )
                ELSE false END
        OR CASE WHEN p.command IN ('email.reply.suppress_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved')
                     AND pg_catalog.lower(p.payload ->> 'conversationId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN EXISTS (
                  SELECT 1
                  FROM ludy_kernel.conversation c
                  LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
                  LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = c.org_id AND pt0.id = c.party_id
                  LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
                  WHERE c.org_id = v_org
                    AND c.id = (pg_catalog.lower(p.payload ->> 'conversationId'))::uuid
                    AND (ci.erased_at IS NOT NULL OR pt.erased_at IS NOT NULL)
                )
                ELSE false END)
    FOR UPDATE OF p
  ), blanked AS (
    UPDATE ludy_kernel.proposal p
    SET payload = pg_catalog.jsonb_build_object('erased', true),
        request_input = CASE WHEN o.command = 'crm.retainer.renewal_approve' THEN NULL ELSE p.request_input END,
        result = CASE WHEN o.command IN ('crm.custom_field.fill_approved', 'crm.retainer.renewal_approve') THEN NULL ELSE p.result END,
        status = CASE WHEN p.status = 'pending' THEN 'rejected' ELSE p.status END,
        decided_at = CASE WHEN p.status = 'pending' THEN pg_catalog.now() ELSE p.decided_at END,
        decided_by = CASE WHEN p.status = 'pending' THEN NULL ELSE p.decided_by END,
        decision_note = CASE
          WHEN p.status = 'pending' THEN CASE
            WHEN o.command IN ('crm.booking.create_approved', 'email.contact.invite_approved', 'crm.custom_field.fill_approved', 'crm.retainer.renewal_approve', 'crm.sales_order.confirm_approved', 'crm.service_pack.send_renewal_approved', 'crm.group_session.send_waitlist_offer_approved', 'crm.gift_card.send_expiry_reminder_approved', 'crm.affiliate.send_settlement_notice_approved', 'crm.lifecycle.send_reminder_approved', 'crm.restock_waitlist.send_notice_approved') THEN 'party erased'
            WHEN o.command = 'kernel.party.fill_contact_approved' THEN CASE WHEN o.party_gone THEN 'party erased' ELSE 'conversation erased' END
            WHEN o.command IN ('crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved') THEN 'booking erased'
            WHEN o.command = 'crm.whatsapp.template_send_approved' THEN 'party erased'
            WHEN o.command IN ('email.reply.suppress_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved') THEN CASE WHEN o.party_gone THEN 'party erased' ELSE 'conversation erased' END
            ELSE 'conversation erased'
          END
          WHEN p.decision_note IS NOT NULL THEN 'erased'
          ELSE NULL
        END
    FROM orphan o
    WHERE p.org_id = v_org AND p.id = o.id
    RETURNING p.id, o.was
  ), logged AS (
    INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
    SELECT v_org, v_actor, v_user, 'kernel.engage.proposal_erased', ludy_kernel.uuid_v7(), 'ok', 'kernel.proposal', b.id,
           pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(b.id::text, 'UTF8')), 'hex'),
           pg_catalog.jsonb_build_object('proposalId', b.id, 'was', b.was)
    FROM blanked b
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO v_n FROM logged;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.engage_proposal_erase_gone() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.engage_proposal_erase_gone() TO ludy_tenant;

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  (
    'engage.catalog_restocked',
    'ludy.engage.write',
    '{"page_id":"id","catalog_item_id":"id","restocked_on":"date"}'::jsonb,
    'ADR-0051'
  )
ON CONFLICT (type) DO UPDATE
  SET scope = EXCLUDED.scope,
      fields = EXCLUDED.fields,
      adr = EXCLUDED.adr;
