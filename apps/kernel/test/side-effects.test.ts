// Every command declares what it does beyond its transaction, and its risk is at least what that derives (plan §4.2,
// §4.7 "Derived risk", #1563). Runtime.register() refuses a declared risk below the derived one; this test fails when a
// command of any module declares none.
import { describe, expect, it } from 'vitest';
import { kernelCommands } from '@ludy/kernel';
import type { Db } from '@ludy/db';
import { Runtime, deriveRisk, type CommandDef } from '@ludy/kernel-runtime';
import { adsCommands } from '@ludy/mod-ads';
import { crmCommands } from '@ludy/mod-crm';
import { financeCommands } from '@ludy/mod-finance';
import { socialCommands } from '@ludy/mod-social';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { numberReseedCommand } from '../src/restore-report.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// Commands whose R3 is policy, not side effect: who may change membership and roles (pinned so an annotation cannot
// lower them).
const POLICY_R3 = ['kernel.member.change_role', 'kernel.member.invite.create', 'kernel.member.remove', 'kernel.member.role.assign', 'kernel.member.role.revoke'];
// Finance commands whose risk is policy, above what their side effect derives (pinned so an annotation cannot lower
// them): the period lock and unlock of ADR-0021 section 7.
const FINANCE_POLICY = { 'finance.period.lock': 'R2', 'finance.period.unlock': 'R3' } as const;
// The choice of Circular 99 for an entity's books and the taking back of a choice (#1403): legal, which the runtime holds at R3 (fresh second factor), pinned so an annotation cannot lower either.
const BOOKS_REGIME_POLICY = ['finance.books.set_regime', 'finance.books.cancel_regime'] as const;

const all = (): Array<CommandDef<unknown, unknown>> =>
  [...kernelCommands, orgPurgeCommand({ store: {} as never }), numberReseedCommand(), ...financeCommands, ...socialCommands, ...crmCommands, ...adsCommands] as Array<CommandDef<unknown, unknown>>;

describe('declared risk and side effects (#1563)', () => {
  it('derives R3 from financial, legal and irreversible effects, R2 from external, R1 from internal, R0 from none', () => {
    expect(['financial', 'legal', 'irreversible', 'external', 'internal', 'none'].map((e) => deriveRisk(e as never))).toEqual(['R3', 'R3', 'R3', 'R2', 'R1', 'R0']);
  });

  it('refuses to register a command whose risk is below the risk its side effect derives', () => {
    const runtime = new Runtime({} as Db, { manifests: TEST_MANIFESTS });
    const def = (risk: 'R1' | 'R3', sideEffect: 'financial' | 'internal') =>
      ({ name: `test.side_effect_${risk}_${sideEffect}`, input: {} as never, risk, sideEffect, access: ['owner'], handler: async () => null }) as unknown as CommandDef<unknown, unknown>;
    expect(() => runtime.register({ commands: [def('R1', 'financial')] })).toThrow(/declared risk R1 is below R3/);
    expect(() => runtime.register({ commands: [def('R3', 'internal'), def('R3', 'financial')] })).not.toThrow();
  });

  it('registers every module with its declared risks', () => {
    expect(() => new Runtime({} as Db, { manifests: TEST_MANIFESTS }).register({ commands: all() })).not.toThrow();
  });

  it('declares a side effect on every command of every module (#1563, #1577, #1578, #1579)', () => {
    const missing = all()
      .filter((c) => c.sideEffect === undefined)
      .map((c) => c.name)
      .sort();
    expect(missing).toEqual([]);
  });

  it('declares the commands that queue mail or run an approved proposal as external effects, R2 (#1563)', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of ['kernel.agent.proposal.approve', 'kernel.mail.contact.queue', 'kernel.proposal.remind', 'kernel.usage.defer']) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external' });
    }
    // Three are system commands no agent may run (no agent access): the runtime gates a system actor by access, not
    // risk, so the reminder, deferral and agent-approval jobs run as before (their database tests run them as the
    // system: proposal-reminders, the usage limits and the T18 agents invariant). What an agent may approve is decided
    // by the approved proposal's command (R1 or R2, within max_risk), never by kernel.agent.proposal.approve's own risk.
    for (const name of ['kernel.agent.proposal.approve', 'kernel.proposal.remind', 'kernel.usage.defer']) {
      expect(byName.get(name), name).toMatchObject({ access: 'system' });
      expect(byName.get(name)?.agent, name).toBeUndefined();
    }
  });

  it('declares the crm commands that mail a customer or change the public booking page as external effects, R2 (#1579)', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of [
      'crm.booking.cancel',
      'crm.booking.confirm',
      'crm.booking.create',
      'crm.booking.manage',
      'crm.booking.move',
      'crm.booking.rebook_invite',
      'crm.booking.remind',
      'crm.booking.zns_remind',
      'crm.order.zns_notify',
      'crm.order.zns_auto_queue',
      'crm.whatsapp.template_send',
      'crm.order.shipment_quote_request',
      'crm.order.shipment_compare_request',
      'crm.order.shipment_create',
      'crm.order.shipment_cancel',
      'crm.shipping.carrier_test_request',
      'crm.event_type.create',
      'crm.event_type.set_active',
      'crm.event_type.update',
    ]) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external' });
    }
  });

  it('declares the social commands that start a platform call, queue mail, post to a chat or change a public page as external effects, R2 (#1578)', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of [
      'social.auto_reply.begin',
      'social.bio.save',
      'social.chat_alert.test',
      'social.comment.begin',
      'social.digest.send',
      'social.edit.begin',
      'social.gate.begin',
      'social.notification.dispatch',
      'social.notification.dispatch_removal',
      'social.pin.begin',
      'social.playlist.begin',
      'social.publish.begin',
      'social.publish.fail_late',
      'social.remove.begin',
      'social.report_branding.remove',
      'social.report_branding.save',
      'social.report_schedule.run',
      'social.report_schedule.test',
      'social.repost.begin',
      'social.review.reopen',
      'social.review.reply',
      'social.review.resolve',
      'social.thread.begin',
    ]) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external' });
    }
    // What the worker records of a platform's answer is a write inside Ludy, so R1, not R0.
    for (const name of ['social.external_post.import', 'social.external_post.record', 'social.late_id.record', 'social.metrics.record']) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R1', sideEffect: 'internal' });
    }
  });

  it('declares the finance commands that post to the ledger as financial, and the year archive as legal, R3 (#1577)', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of [
      'finance.closing.record',
      'finance.depreciation.record',
      'finance.journal.reverse',
      'finance.journal_voucher.record',
      'finance.marketplace_settlement.record',
      'finance.marketplace_payout.record',
      'finance.marketplace_fee_clearing.record',
      'finance.opening_balance.post',
      'finance.payroll_payment.record',
      'finance.payroll_posting.record',
      'finance.purchase.record',
      'finance.stock.close_period',
      'finance.stock.count_confirm',
      'finance.voucher.record',
    ]) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R3', sideEffect: 'financial' });
    }
    expect(byName.get('finance.archive.build')).toMatchObject({ risk: 'R3', sideEffect: 'legal' });
  });

  it('declares the finance commands that queue mail or call the tax portal as external effects, R2 (#1577)', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of ['finance.missing_invoices.remind', 'finance.missing_invoices.request', 'finance.portal_sync.call']) {
      expect(byName.get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external' });
      // None is open to agents, so no actor's rights change.
      expect(byName.get(name)?.agent, name).toBeUndefined();
    }
    // The reminder stays a system command: the runtime gates the worker by access, not risk.
    expect(byName.get('finance.missing_invoices.remind')).toMatchObject({ access: 'system' });
  });

  it('keeps the finance period lock and unlock at their policy risk', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const [name, risk] of Object.entries(FINANCE_POLICY)) expect(byName.get(name), name).toMatchObject({ risk, sideEffect: 'internal' });
  });

  it('keeps the books regime commands legal, at R3', () => {
    const byName = new Map(all().map((c) => [c.name, c]));
    for (const name of BOOKS_REGIME_POLICY) expect(byName.get(name), name).toMatchObject({ risk: 'R3', sideEffect: 'legal' });
  });

  it('keeps the membership and role commands at R3', () => {
    const byName = new Map(all().map((c) => [c.name, c.risk]));
    for (const name of POLICY_R3) expect(byName.get(name), name).toBe('R3');
  });
});

// Running ads (ADR-0043, #2294): what only stops or reduces spend is a direct R2 command; what starts or raises it, or opens the
// way to it, runs only as an approved proposal (R3 financial, access 'proposal') asked for through an R1 preparer. Pinned by
// name so an annotation cannot lower the first, raise the second or make a direct command of what must be a proposal.
describe('the risk of the commands of running ads (#2294)', () => {
  const byName = () => new Map(all().map((c) => [c.name, c]));
  const OPENING = ['ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.launches.unblock'];
  const PREPARERS = ['ads.write.prepare_enable', 'ads.account.prepare_enable_write', 'ads.cap.prepare_set', 'ads.launches.prepare_unblock'];

  it('keeps every command that opens the way to spend an R3 financial proposal command, never a direct one', () => {
    for (const name of OPENING) {
      expect(byName().get(name), name).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'proposal' });
    }
  });

  it('asks for each of them through an R1 preparer of the owner alone that posts nothing (an owner or an admin approves)', () => {
    for (const name of PREPARERS) {
      expect(byName().get(name), name).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner'] });
    }
  });

  it('keeps what only stops or lowers spend R2 external, and the switch off and the lowering the owner’s', () => {
    expect(byName().get('ads.pause_all')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner', 'admin'] });
    for (const name of ['ads.write.disable', 'ads.account.disable_write', 'ads.cap.lower']) {
      expect(byName().get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner'] });
    }
  });

  it('keeps the write connection the owner’s to make and an owner’s or an admin’s to close, R2 external', () => {
    expect(byName().get('ads.account.link_write')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner'] });
    expect(byName().get('ads.account.disconnect')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner', 'admin'] });
    // What the platform's data deletion request runs for a write grant alone is the system's.
    expect(byName().get('ads.account.forget_write')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: 'system' });
  });

  it('keeps the launch of a drafted campaign (W1, #2295) an R3 financial proposal command asked for through an R1 preparer of owners and admins, and the drafts R1', () => {
    expect(byName().get('ads.campaign.launch')).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'proposal' });
    expect(byName().get('ads.campaign.prepare_launch')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner', 'admin'] });
    for (const name of ['ads.campaign.draft_save', 'ads.campaign.bundle_save', 'ads.campaign.draft_discard']) {
      expect(byName().get(name), name).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner', 'admin', 'member'] });
    }
    for (const name of ['ads.campaign.launch', 'ads.campaign.prepare_launch', 'ads.campaign.draft_save', 'ads.campaign.bundle_save', 'ads.campaign.draft_discard']) {
      expect(byName().get(name)?.agent, name).toBeUndefined();
    }
  });

  it('keeps the boost of a published post (W3, #3834) an R1 internal draft of owners, admins and members with no agent: the launch it leads to is still the R3 proposal command', () => {
    expect(byName().get('ads.boost.draft')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner', 'admin', 'member'] });
    expect(byName().get('ads.boost.draft')?.agent).toBeUndefined();
    // The boost has no launch of its own: it writes the same draft and the same proposal command runs it.
    expect([...byName().keys()].filter((name) => name.startsWith('ads.boost.'))).toEqual(['ads.boost.draft']);
    expect(byName().get('ads.campaign.launch')).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'proposal' });
  });

  it('keeps the automatic Boost (W6, #6511) one R3 proposal command asked for by an owner, a way to switch it off for owners and admins, and a system-only run, none of them for an agent', () => {
    expect(byName().get('ads.autoboost.enable')).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'proposal' });
    expect(byName().get('ads.autoboost.prepare_enable')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner'] });
    expect(byName().get('ads.autoboost.disable')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner', 'admin'] });
    expect(byName().get('ads.autoboost.run_one')).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'system' });
    // The Inbox item of a post over its cap (part 2b, #6539): the system alone builds the request and files it, as R1 internal commands that write nothing but the proposal.
    expect(byName().get('ads.autoboost.prepare_approval')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: 'system' });
    expect(byName().get('kernel.proposal.request_system')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: 'system' });
    expect([...byName().keys()].filter((name) => name.startsWith('ads.autoboost.')).sort()).toEqual(['ads.autoboost.disable', 'ads.autoboost.enable', 'ads.autoboost.prepare_approval', 'ads.autoboost.prepare_enable', 'ads.autoboost.run_one']);
    for (const name of ['ads.autoboost.enable', 'ads.autoboost.prepare_enable', 'ads.autoboost.disable', 'ads.autoboost.run_one', 'ads.autoboost.prepare_approval', 'kernel.proposal.request_system']) {
      expect(byName().get(name)?.agent, name).toBeUndefined();
    }
  });

  it('keeps the issue of a sales e-invoice (#2502) an R3 legal proposal command asked for through an R1 preparer of owners, admins and members, and no agent either', () => {
    expect(byName().get('finance.einvoice.issue')).toMatchObject({ risk: 'R3', sideEffect: 'legal', access: 'proposal' });
    expect(byName().get('finance.einvoice.prepare_issue')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner', 'admin', 'member'] });
    for (const name of ['finance.einvoice.issue', 'finance.einvoice.prepare_issue']) expect(byName().get(name)?.agent, name).toBeUndefined();
  });

  it('keeps the e-invoice issue job (#2502) a system-only R2 begin that commits the provider call, and R1 records, none of them an agent', () => {
    expect(byName().get('finance.einvoice.job_begin')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: 'system' });
    expect(byName().get('finance.einvoice.job_files')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: 'system' });
    expect(byName().get('finance.einvoice.job_record')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: 'system' });
    for (const name of ['finance.einvoice.job_begin', 'finance.einvoice.job_files', 'finance.einvoice.job_record']) expect(byName().get(name)?.agent, name).toBeUndefined();
  });

  it('keeps the cancel of a launch that has not started (W2-2, #2296) an R2 command of owners and admins: it only releases what a plan holds against the caps', () => {
    expect(byName().get('ads.launch.cancel')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner', 'admin'] });
  });

  // Managing a running ad (W4, #3835): what can start or raise spend (a resume, a raise, an extension) is an R3 financial proposal command approved like a launch and asked
  // for through an R1 preparer; what only reduces or stops spend (a pause, an archive, a lower budget, a shorter schedule) and the cancel of a change never begun are the
  // owner's or an admin's own R2 external commands; the job's two commands are the system's.
  const MANAGE_APPROVED = ['ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend'];
  const MANAGE_PREPARERS = ['ads.object.prepare_resume', 'ads.budget.prepare_raise', 'ads.schedule.prepare_extend'];
  const MANAGE_REDUCING = ['ads.object.pause', 'ads.object.archive', 'ads.budget.lower', 'ads.schedule.shorten', 'ads.manage.cancel'];

  it('keeps a resume, a raise and an extension of a running ad (W4, #3835) R3 financial proposal commands, never a direct one', () => {
    for (const name of MANAGE_APPROVED) expect(byName().get(name), name).toMatchObject({ risk: 'R3', sideEffect: 'financial', access: 'proposal' });
  });

  it('asks for each of them through an R1 internal preparer of owners and admins, which writes nothing', () => {
    for (const name of MANAGE_PREPARERS) expect(byName().get(name), name).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: ['owner', 'admin'] });
  });

  it('keeps a pause, an archive, a lower budget, a shorter schedule and the cancel of a change never begun R2 external, owners and admins', () => {
    for (const name of MANAGE_REDUCING) expect(byName().get(name), name).toMatchObject({ risk: 'R2', sideEffect: 'external', access: ['owner', 'admin'] });
  });

  it('keeps the manage job’s begin an R2 external command and its record an R1 internal one, both the system’s alone', () => {
    expect(byName().get('ads.manage.begin')).toMatchObject({ risk: 'R2', sideEffect: 'external', access: 'system' });
    expect(byName().get('ads.manage.record')).toMatchObject({ risk: 'R1', sideEffect: 'internal', access: 'system' });
  });

  it('lets no agent run any of them', () => {
    for (const name of [...OPENING, ...PREPARERS, 'ads.write.disable', 'ads.account.disable_write', 'ads.pause_all', 'ads.cap.lower', 'ads.account.link_write', 'ads.account.disconnect', 'ads.account.forget_write', 'ads.launch.cancel', ...MANAGE_APPROVED, ...MANAGE_PREPARERS, ...MANAGE_REDUCING, 'ads.manage.begin', 'ads.manage.record']) {
      expect(byName().get(name)?.agent, name).toBeUndefined();
    }
  });
});
