// SPDX-License-Identifier: AGPL-3.0-only
// What the per-org app gate lets through while an app is off (ADR-0053 section 3, slice b): the definitions that declare runsWhenOff are an
// exact list, so a new one is a visible, reviewed addition (a change to this protected file and its security review), never a quiet one made in
// a module. Each is a keeping duty (retention, shredding, erasure, a leaver's links, the reseal of a sealed key) or a command that only stops
// spend, revokes a link or deletes, or a read for one, of an app; none is of kernel, which the gate never refuses.
// The list is strict: the 13 commands that RECORD the outcome of an irreversible call a job already made (#3310; a switch-off between the call
// and its record would lose the outcome and a later retry could do the call twice), the 2 eSign keeping commands (#3406 / #3323), and the 3
// Social takedown commands (#3310, C3c) that are not records: a takedown stops the exposure of a post, so it still goes out while Social is off
// (the record of an outcome is kept; the notice of a failed one runs through social.notification.dispatch_removal, #3456).
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { moduleDefinitions } from '../../src/kernel.ts';

const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'crove-auth' });
const { commands, queries } = moduleDefinitions(config);
const named = (defs: readonly { name: string; runsWhenOff?: string }[]) => defs.filter((d) => d.runsWhenOff !== undefined).map((d) => d.name).sort();

describe('definitions that run while their app is off for an org (ADR-0053)', () => {
  // The commands that record the outcome of an external write already made (slice c).
  const RECORDS = [
    'email.hook.record',
    'finance.einvoice.notice_mail_settle',
    'mail.hosted_domain.complete_claim_release',
    'mail.hosted_mailbox.ack_revoke',
    'mail.message.record_send',
    'meetings.hook.record',
    'messenger.hook.record',
    'sign.anchor.record',
    'sign.hook.record',
    'social.auto_reply.record',
    'social.comment.record',
    'social.edit.record',
    'social.gate.record',
    'social.pin.record',
    'social.playlist.record',
    'social.publish.record',
    'social.remove.record',
    'social.repost.record',
    'social.thread.record',
  ];

  // The eSign keeping commands that run while Sign is off (#3323).
  const SIGN_KEEPING = ['sign.envelope.expire_sweep', 'sign.org.cleanup'];

  // The Social takedown commands that run while Social is off (C3c): a takedown stops exposure, so it is never refused for an app that is off.
  const TAKEDOWN = ['social.remove.begin', 'social.remove.schedule', 'social.remove.watch'];

  // The notice of a failed planned takedown (#3456): while Social is off the worker runs this narrow dispatch (it handles only social.variant.remove_failed and starts no push),
  // so the owners and admins are told by mail instead of waiting for the app.
  const TAKEDOWN_NOTICE = ['social.notification.dispatch_removal'];

  it('are exactly these commands', () => {
    const current = [
      'ads.account.delete_history',
      'ads.account.disable_write',
      'ads.account.disconnect',
      'ads.account.erase',
      'ads.account.forget_write',
      'ads.autoboost.disable',
      'ads.cap.lower',
      'ads.launch.stop',
      'ads.pause.begin',
      'ads.pause.record',
      'ads.pause_all',
      'ads.token_revoke.record',
      'ads.write.disable',
      'crm.booking_feed.revoke',
      'crm.booking_feed.revoke_for_member',
      'crm.import.expire',
      'crm.order.shipment_pii_redact',
      'crm.quote.revoke_link',
      'crm.rep_mailbox.disconnect',
      'crm.rep_mailbox.finish_disconnect',
      'finance.marketplace_retention.apply',
      // Empties a list of catalogue item names a person asked for within 10 minutes (#4153), so it runs while Finance is off.
      'finance.misa_amis_item_lookup.expire',
      'finance.supplier_bank_account.erase',
      'hr.chat.reseal',
      'hr.payroll.employee.erase',
      'hr.recruiting.candidate.erase',
      'mail.hosted_domain.begin_claim_release',
      'mail.mailbox.disconnect',
      'mail.mailbox.finish_disconnect',
      'mail.mailbox.revoke_for_member',
      'meetings.chat.reseal',
      'meetings.live.stop',
      'meetings.media.discard',
      'meetings.media_key.reseal',
      'meetings.meeting.delete',
      'meetings.meeting.owner_delete',
      'meetings.meeting.owner_list',
      'meetings.retention.shred',
      'meetings.shred.replay',
      'meetings.translation.transcript_stop',
      'notes.member_items.purge',
      'notes.notebook_share_link.revoke',
      'notes.share_link.revoke',
      'notes.todo_feed.revoke',
      'notes.todo_feed.revoke_for_member',
      'notes.trash.empty',
      'projects.calendar_feed.revoke',
      'projects.intake_form.revoke',
      'social.calendar_feed.revoke',
      'social.chat_alert.reseal',
      'social.links.revoke_for_member',
      'social.report_link.revoke',
      'social.review_link.revoke',
    ].sort();
    // Step 1 of 2 (Refs #5914, ADR-0063 section 7): hr.minutes_copy.delete and meetings.minutes.detach_hr remove an attached HR copy of meeting minutes while HR or Teamwork is off. notes.share_link.revoke (#8344), notes.notebook_share_link.revoke (#10619), projects.intake_form.revoke (#8342), projects.calendar_feed.revoke (#9409), sign.anchor.record (#9180 -> #9230), email.hook.record (#10370), messenger.hook.record (#11757), and crm.rep_mailbox.{disconnect,finish_disconnect} (#13111, Step 0b #13158) graduated.
    // Ludy Mail Slice 1 (#13414) graduated mail.mailbox.{disconnect,finish_disconnect,revoke_for_member}; Slice 2b (#13487) graduated mail.message.record_send into RECORDS.
    // Step 0 of 2 for Ludy Mail Phase 2 Slice 5b P2 hardening (#13566, Refs #13355): hosted domain claim release lock/completion and hosted mailbox credential rotation ack must still record outcomes while Mail is off.
    const pending = new Set([
      'hr.minutes_copy.delete',
      'meetings.minutes.detach_hr',
      'mail.hosted_domain.begin_claim_release',
      'mail.hosted_domain.complete_claim_release',
      'mail.hosted_mailbox.ack_revoke',
    ]);
    expect(named(commands).filter((name) => !pending.has(name))).toEqual([...current, ...RECORDS, ...SIGN_KEEPING, ...TAKEDOWN, ...TAKEDOWN_NOTICE].sort());
  });

  it('are exactly these queries', () => {
    // Ludy Mail Slice 1 (#13414, graduated from Step 0 #13404): mail.mailbox.worker_context graduated into the active list below.
    expect(named(queries)).toEqual(
      [
        'ads.account.live',
        'ads.launch.live',
        'ads.pause.pending',
        'crm.quote.live_links',
        'crm.rep_mailbox.worker_context',
        'finance.marketplace_retention.key',
        'hr.chat.target',
        'mail.mailbox.worker_context',
        'meetings.chat.target',
        'meetings.media.orphan_keys',
        'social.chat_alert.target',
        'social.report_link.live',
        'social.review_link.live',
      ].sort(),
    );
  });

  it('each give a one-line reason, and none is a kernel definition', () => {
    for (const def of [...commands, ...queries] as Array<{ name: string; runsWhenOff?: string }>) {
      if (def.runsWhenOff === undefined) continue;
      expect(def.runsWhenOff.trim().length, def.name).toBeGreaterThanOrEqual(10);
      expect(def.runsWhenOff, def.name).not.toContain('\n');
      expect(def.name.startsWith('kernel.'), def.name).toBe(false);
    }
  });
});
