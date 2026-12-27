// SPDX-License-Identifier: AGPL-3.0-only
// The tools an AI app asks a person with (epic #3857, E4, issue #3863): who is offered which, that each is a strict, not-read-only descriptor over the proposal-only twin of one command, and that a call
// hands the twin `{ payload }` and nothing else. The database and end-to-end tests of the twins (engage-proposals.db.test.ts) run what a call does.
import { describe, expect, it } from 'vitest';
import { ENGAGE_PROPOSALS } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';

const grant = (scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({ type: 'user', userId: 'u1', aal: 'aal1', mcp: { grantId: 'g1', clientId: 'c', clientName: 'Dy', scopes, kind } });
const calls: Array<{ name: string; input: unknown }> = [];
const runtime = {
  execute: async (name: string, input: unknown) => {
    calls.push({ name, input });
    return { proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' };
  },
} as unknown as Runtime;
const listed = (actor: UserActor) => toolsFor(runtime, actor, 'org', new DraftBudget(), new McpWriteBudget());

const TOOLS: Record<string, string> = {
  ludy_conversation_reply: 'kernel.conversation.reply_approved',
  ludy_conversation_reply_privately: 'kernel.conversation.reply_privately_approved',
  ludy_conversation_hide: 'kernel.conversation.hide_approved',
  ludy_conversation_follow_up: 'kernel.conversation.follow_up_approved',
  ludy_conversation_request_info: 'kernel.conversation.request_info_approved',
  ludy_party_fill_contact_propose: 'kernel.party.fill_contact_approved',
  ludy_zalo_broadcast_send: 'kernel.zalo.broadcast_send_approved',
  ludy_quote_send: 'crm.quote.send_approved',
  ludy_quote_accept: 'crm.quote.accept_approved',
  ludy_booking_type_create: 'crm.event_type.create_approved',
  ludy_booking_create: 'crm.booking.create_approved',
  ludy_booking_move: 'crm.booking.move_approved',
  ludy_booking_cancel: 'crm.booking.cancel_approved',
  ludy_booking_rebook_invite: 'crm.booking.rebook_invite_approved',
  ludy_booking_send_deposit_reminder: 'crm.booking.send_deposit_reminder_approved',
  ludy_booking_zns_remind: 'crm.booking.zns_remind_approved',
  ludy_order_zns_notify: 'crm.order.zns_notify_approved',
  ludy_whatsapp_template_send: 'crm.whatsapp.template_send_approved',
  ludy_order_shipment_create: 'crm.order.shipment_create_approved',
  ludy_sales_order_create_direct: 'crm.sales_order.create_direct_approved',
  ludy_sales_order_deliver: 'crm.sales_order.deliver_approved',
  ludy_sales_order_cancel: 'crm.sales_order.cancel_approved',
  ludy_sales_order_confirm: 'crm.sales_order.confirm_approved',
  ludy_order_send_payment_link: 'crm.sales_order.send_payment_link_approved',
  ludy_crm_service_pack_send_renewal: 'crm.service_pack.send_renewal_approved',
  ludy_crm_group_session_send_waitlist_offer: 'crm.group_session.send_waitlist_offer_approved',
  ludy_crm_gift_card_send_expiry_reminder: 'crm.gift_card.send_expiry_reminder_approved',
  ludy_crm_affiliate_send_settlement_notice: 'crm.affiliate.send_settlement_notice_approved',
  ludy_crm_lifecycle_send_reminder: 'crm.lifecycle.send_reminder_approved',
  ludy_crm_restock_waitlist_send_notice: 'crm.restock_waitlist.send_notice_approved',
  ludy_crm_custom_field_fill_propose: 'crm.custom_field.fill_approved',
  ludy_post_submit: 'social.post.submit_approved',
  ludy_variant_schedule: 'social.variant.schedule_approved',
  ludy_occasion_pack_apply: 'social.occasion.pack_apply_approved',
  ludy_email_campaign_schedule: 'email.campaign.schedule_approved',
  ludy_email_contact_invite: 'email.contact.invite_approved',
  ludy_email_sequence_draft_propose: 'email.sequence.create_approved',
  ludy_email_sequence_pause: 'email.sequence.pause_approved',
  ludy_email_campaign_pause: 'email.campaign.pause_approved',
  ludy_ads_pause_all: 'ads.pause_all_approved',
  ludy_ads_launch_stop: 'ads.launch.stop_approved',
  ludy_ads_object_pause: 'ads.object.pause_approved',
  ludy_ads_object_archive: 'ads.object.archive_approved',
  ludy_ads_budget_lower: 'ads.budget.lower_approved',
  ludy_ads_schedule_shorten: 'ads.schedule.shorten_approved',
  ludy_ads_change_cancel: 'ads.manage.cancel_approved',
  ludy_ads_conversion_destination_action: 'ads.conversion.destination_action_approved',
};
const ENGAGE_TOOLS = Object.entries(TOOLS).filter(([, c]) => !c.startsWith('ads.')).map(([t]) => t);
const ADS_TOOLS = Object.entries(TOOLS).filter(([, c]) => c.startsWith('ads.')).map(([t]) => t);
const names = (actor: UserActor) => listed(actor).map((t) => t.name).filter((n) => n in TOOLS);

describe('the Engage proposal tools (#3863)', () => {
  it('has one tool for each of the 47 twins of ENGAGE_PROPOSALS, and none for another command (the four ads commands that start or raise spend are not offered, by decision)', () => {
    expect(Object.values(TOOLS).sort()).toEqual(ENGAGE_PROPOSALS.map((p) => p.command).sort());
    expect(Object.values(TOOLS)).toHaveLength(47);
    for (const raised of ['ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend']) expect(Object.values(TOOLS).join(' ')).not.toContain(raised);
  });

  it('offers them by write scope: the Inbox, CRM and Social tools to ludy.engage.write, the ads tools to ludy.ads.draft, none to a read-only grant, and none to a member-bound grant', () => {
    expect(names(grant(['ludy.read']))).toEqual([]);
    expect(names(grant(['ludy.read', 'ludy.engage.write'])).sort()).toEqual([...ENGAGE_TOOLS].sort());
    expect(names(grant(['ludy.read', 'ludy.ads.draft'])).sort()).toEqual([...ADS_TOOLS].sort());
    expect(names(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'])).sort()).toEqual(Object.keys(TOOLS).sort());
    expect(names(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'], 'member'))).toEqual([]);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).toEqual([]);
  });

  it('makes each a write descriptor under its twin\'s scope, with a strict argument schema, a module where the app can be switched off, and a description that says it only asks', () => {
    const all = listed(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'])).filter((t) => t.name in TOOLS);
    expect(all.length).toBe(47);
    for (const tool of all) {
      const twin = ENGAGE_PROPOSALS.find((p) => p.command === TOOLS[tool.name]);
      expect(tool.writeScope, tool.name).toBe(twin?.scope);
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(tool.argsSchema.safeParse({ smuggled: 1 }).success, tool.name).toBe(false);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.description, tool.name).toMatch(/does NOT do this/);
      expect(tool.description, tool.name).toMatch(/waits in Ludy for a person/);
      expect(tool.rows({}), tool.name).toBe(0);
    }
    const module = (name: string) => all.find((t) => t.name === name)?.module;
    expect(module('ludy_occasion_pack_apply')).toBe('social');
    expect(module('ludy_booking_type_create')).toBe('crm');
    expect(module('ludy_booking_create')).toBe('crm');
    expect(module('ludy_booking_move')).toBe('crm');
    expect(module('ludy_booking_rebook_invite')).toBe('crm');
    expect(module('ludy_booking_send_deposit_reminder')).toBe('crm');
    expect(module('ludy_crm_service_pack_send_renewal')).toBe('crm');
    expect(module('ludy_crm_group_session_send_waitlist_offer')).toBe('crm');
    expect(module('ludy_crm_gift_card_send_expiry_reminder')).toBe('crm');
    expect(module('ludy_crm_lifecycle_send_reminder')).toBe('crm');
    expect(module('ludy_crm_restock_waitlist_send_notice')).toBe('crm');
    expect(module('ludy_quote_send')).toBe('crm');
    expect(module('ludy_quote_accept')).toBe('crm');
    expect(module('ludy_sales_order_create_direct')).toBe('crm');
    expect(module('ludy_sales_order_deliver')).toBe('crm');
    expect(module('ludy_sales_order_cancel')).toBe('crm');
    expect(module('ludy_sales_order_confirm')).toBe('crm');
    expect(module('ludy_crm_custom_field_fill_propose')).toBe('crm');
    expect(module('ludy_order_zns_notify')).toBe('crm');
    expect(module('ludy_whatsapp_template_send')).toBe('crm');
    expect(module('ludy_email_campaign_schedule')).toBe('email');
    expect(module('ludy_email_contact_invite')).toBe('email');
    expect(module('ludy_email_sequence_draft_propose')).toBe('email');
    expect(module('ludy_email_sequence_pause')).toBe('email');
    expect(module('ludy_email_campaign_pause')).toBe('email');
    for (const tool of ADS_TOOLS) expect(module(tool), tool).toBe('ads');
    expect(module('ludy_post_submit')).toBe('social');
    expect(module('ludy_ads_pause_all')).toBe('ads');
    expect(module('ludy_conversation_reply')).toBeUndefined();
  });

  it('hands the twin the arguments as its payload, and answers the proposal that waits, nothing else', async () => {
    const reply = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_conversation_reply');
    const args = { conversationId: '00000000-0000-4000-8000-000000000001', body: 'Xin chào', lastSeenSeq: 3 };
    expect(reply?.argsSchema.safeParse(args).success).toBe(true);
    expect(reply?.argsSchema.safeParse({ ...args, body: '' }).success).toBe(false);
    calls.length = 0;
    expect(await reply?.read(args)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'kernel.conversation.reply_approved', input: { payload: args } }]);
  });
});

describe('the reply tool and the saved replies it names (#6609)', () => {
  it('tells the coworker where a savedReplyId comes from, and that read is offered to exactly the grants that are offered the reply', () => {
    const reply = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_conversation_reply');
    expect(reply?.description).toMatch(/savedReplyId/);
    expect(reply?.description).toMatch(/ludy_saved_replies/);
    expect(reply?.description).toMatch(/ludy_help_articles_search/);
    // A reply on a comment thread is public, and its limits are judged only at the approval (#6627).
    expect(reply?.description).toMatch(/comment_thread/);
    expect(reply?.description).toMatch(/PUBLIC/);
    expect(reply?.description).toMatch(/stays pending/);
    // The placeholder is refused when the call is made, by the tool's own argument schema.
    expect(reply?.argsSchema.safeParse({ conversationId: '00000000-0000-4000-8000-000000000001', body: 'Chào {tên}', lastSeenSeq: 1 }).success).toBe(false);
    expect(reply?.argsSchema.safeParse({ conversationId: '00000000-0000-4000-8000-000000000001', body: 'Dạ có ạ', lastSeenSeq: 1 }).success).toBe(true);
    // The private reply twin refuses the placeholder the same way and also directs Dy to cite Help Center articles.
    const privately = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_conversation_reply_privately');
    expect(privately?.description).toMatch(/ludy_help_articles_search/);
    const messageId = '00000000-0000-4000-8000-000000000002';
    expect(privately?.argsSchema.safeParse({ messageId, body: 'Chào {tên}' }).success).toBe(false);
    expect(privately?.argsSchema.safeParse({ messageId, body: 'Dạ shop nhắn riêng ạ' }).success).toBe(true);
    expect(listed(grant(['ludy.read', 'ludy.engage.write'])).some((t) => t.name === 'ludy_saved_replies')).toBe(true);
    expect(listed(grant(['ludy.read', 'ludy.engage.write'], 'member')).some((t) => t.name === 'ludy_saved_replies')).toBe(false);
    for (const scopes of [['ludy.read'], ['ludy.read', 'ludy.ads.draft']]) expect(listed(grant(scopes)).some((t) => t.name === 'ludy_saved_replies')).toBe(false);
  });
});

describe('the follow-up task tool and the seats it names (#4369)', () => {
  it('tells the coworker where a seat id comes from, and that tool is offered to exactly the grants that are offered the follow-up', () => {
    for (const scopes of [['ludy.read', 'ludy.engage.write'], ['ludy.read', 'ludy.engage.write', 'ludy.ads.draft']]) {
      const tools = listed(grant(scopes));
      const followUp = tools.find((t) => t.name === 'ludy_conversation_follow_up');
      expect(followUp?.description).toMatch(/assigneePositionId/);
      expect(followUp?.description).toMatch(/ludy_seats_list/);
      expect(tools.some((t) => t.name === 'ludy_seats_list')).toBe(true);
    }
    // A member-bound grant is offered neither.
    const memberTools = listed(grant(['ludy.read', 'ludy.engage.write'], 'member'));
    expect(memberTools.some((t) => t.name === 'ludy_conversation_follow_up' || t.name === 'ludy_seats_list')).toBe(false);
    // A grant that is not offered the follow-up is not offered the seats either.
    for (const scopes of [['ludy.read'], ['ludy.read', 'ludy.ads.draft']]) {
      const tools = listed(grant(scopes));
      expect(tools.some((t) => t.name === 'ludy_conversation_follow_up')).toBe(false);
      expect(tools.some((t) => t.name === 'ludy_seats_list')).toBe(false);
    }
  });
});

describe('the Email campaign send tool (#6441)', () => {
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_email_campaign_schedule');
  const id = '00000000-0000-4000-8000-000000000002';

  it('takes the campaign id and an optional time with an offset, nothing else, and says a person must already have approved the campaign', () => {
    expect(tool()?.argsSchema.safeParse({ id }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse({ id, sendAt: '2030-01-01T09:00:00+07:00' }).success).toBe(true);
    for (const bad of [{}, { id, sendAt: '2030-01-01 09:00' }, { id, sendAt: '2030-01-01T09:00:00' }, { id, idempotencyKey: id }, { id, status: 'approved' }, { id: 'not-an-id' }]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(tool()?.description).toMatch(/ALREADY approved/);
    expect(tool()?.description).toMatch(/ludy_email_campaigns/);
    expect(tool()?.description).toMatch(/3-mails-in-24-hours/);
  });

  it('hands the twin the arguments as its payload and answers the proposal that waits', async () => {
    calls.length = 0;
    expect(await tool()?.read({ id, sendAt: '2030-01-01T09:00:00+07:00' })).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'email.campaign.schedule_approved', input: { payload: { id, sendAt: '2030-01-01T09:00:00+07:00' } } }]);
  });

  it('is offered to a company grant with ludy.engage.write only, not to a read-only, a member-bound or an ads-only grant', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_email_campaign_schedule')).toBe(false);
    }
    expect(tool()).toBeDefined();
  });
});

describe('the ZNS booking reminder and order notice tools (#8197, #8178)', () => {
  it('tells the coworker to check consentProven and propose ludy_conversation_reply instead for unproven phones', () => {
    const zns = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_booking_zns_remind');
    expect(zns?.description).toMatch(/consentProven/);
    expect(zns?.description).toMatch(/ludy_conversation_reply/);
    const orderZns = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_order_zns_notify');
    expect(orderZns?.description).toMatch(/ludy_zns_status/);
    expect(orderZns?.description).toMatch(/znsNoticeConsent\.proven/);
    expect(orderZns?.description).toMatch(/ludy_conversation_reply/);
  });
});

describe('the default booking event type proposal tool (#8207)', () => {
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_booking_type_create');

  it('accepts an empty object for one-click defaults or safe overrides, and refuses hostUserId, google_meet, or unknown keys', () => {
    expect(tool()?.argsSchema.safeParse({}).success).toBe(true);
    expect(
      tool()?.argsSchema.safeParse({
        title: 'Tư vấn làm móng 30 phút',
        slug: 'lam-mong-30',
        durationMin: 30,
        minNoticeMin: 120,
        horizonDays: 30,
        locationKind: 'in_person',
        locationValue: '12 Nguyễn Huệ',
        description: 'Gặp tại tiệm',
      }).success,
    ).toBe(true);
    for (const bad of [
      { hostUserId: '00000000-0000-4000-8000-000000000001' },
      { locationKind: 'google_meet' },
      { slug: 'Bad Slug!' },
      { durationMin: 4 },
      { horizonDays: 0 },
      { active: true },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(tool()?.description).toMatch(/ludy_booking_slots/);
    expect(tool()?.description).toMatch(/ludy_conversation_reply/);
  });

  it('hands crm.event_type.create_approved the payload and returns the pending proposal', async () => {
    calls.length = 0;
    expect(await tool()?.read({})).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.event_type.create_approved', input: { payload: {} } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_booking_type_create')).toBe(false);
    }
    expect(tool()).toBeDefined();
  });
});

describe('the Email sequence draft-proposal and safety-pause tools (#10763)', () => {
  const topicId = '00000000-0000-4000-8000-000000000010';
  const id = '00000000-0000-4000-8000-000000000011';
  const validDraftArgs = {
    name: 'Chào mừng khách mới',
    topicId,
    steps: [
      {
        stepOrder: 1,
        delayHours: 0,
        locale: 'vi' as const,
        subject: 'Chào mừng bạn',
        blocks: [{ type: 'text' as const, text: 'Xin chào {{recipient_name}}' }],
      },
    ],
  };

  it('ludy_email_sequence_draft_propose enforces strict schema, contiguous stepOrder, lint safety, and <= 7500-char steps cap before calling runtime.execute', async () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_email_sequence_draft_propose');
    expect(tool).toBeDefined();
    expect(tool?.argsSchema.safeParse(validDraftArgs).success).toBe(true);
    // Rejects aiDrafted smuggling, idempotencyKey smuggling, non-contiguous steps, unsafe URLs, and oversized steps JSON.
    const oversizedSteps = [
      {
        stepOrder: 1,
        delayHours: 0,
        locale: 'vi' as const,
        subject: 'Dài quá mức',
        blocks: Array.from({ length: 20 }, () => ({ type: 'text' as const, text: 'a'.repeat(400) })),
      },
    ];
    for (const bad of [
      { ...validDraftArgs, aiDrafted: false },
      { ...validDraftArgs, idempotencyKey: id },
      { ...validDraftArgs, status: 'active' },
      { ...validDraftArgs, steps: [{ ...validDraftArgs.steps[0]!, stepOrder: 2 }] },
      { ...validDraftArgs, steps: [validDraftArgs.steps[0]!, { ...validDraftArgs.steps[0]!, stepOrder: 1 }] },
      {
        ...validDraftArgs,
        steps: [
          {
            ...validDraftArgs.steps[0]!,
            blocks: [
              { type: 'text' as const, text: 'Xin chào' },
              { type: 'button' as const, label: 'Xem', url: 'javascript:alert(1)' },
            ],
          },
        ],
      },
      {
        ...validDraftArgs,
        steps: [
          {
            ...validDraftArgs.steps[0]!,
            blocks: [
              { type: 'text' as const, text: 'Xin chào' },
              { type: 'image' as const, url: 'data:image/svg+xml,<svg/>', alt: 'x' },
            ],
          },
        ],
      },
      { ...validDraftArgs, steps: oversizedSteps },
    ]) {
      expect(tool?.argsSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 120)).toBe(false);
    }

    // Calling read() directly with invalid steps fails 422 before hitting runtime.execute.
    calls.length = 0;
    await expect(tool?.read({ ...validDraftArgs, steps: oversizedSteps })).rejects.toMatchObject({ code: 'SEQUENCE_STEPS_TOO_LARGE', status: 422 });
    expect(calls).toHaveLength(0);

    // Invalid triggerConfig for CRM trigger kinds fails 422 before hitting runtime.execute (#11817).
    await expect(tool?.read({ ...validDraftArgs, triggerKind: 'tag_added' })).rejects.toMatchObject({
      code: 'SEQUENCE_TRIGGER_CONFIG_INVALID',
      status: 422,
    });
    await expect(tool?.read({ ...validDraftArgs, triggerKind: 'topic_subscribed', triggerConfig: { tag: 'VIP' } })).rejects.toMatchObject({
      code: 'SEQUENCE_TRIGGER_CONFIG_INVALID',
      status: 422,
    });
    expect(calls).toHaveLength(0);

    expect(await tool?.read(validDraftArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'email.sequence.create_approved', input: { payload: validDraftArgs } }]);

    // CRM-triggered sequence draft proposal with valid triggerConfig succeeds (#11817).
    calls.length = 0;
    const tagDraftArgs = { ...validDraftArgs, triggerKind: 'tag_added' as const, triggerConfig: { tag: 'VIP' } };
    expect(tool?.argsSchema.safeParse(tagDraftArgs).success).toBe(true);
    expect(await tool?.read(tagDraftArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'email.sequence.create_approved', input: { payload: tagDraftArgs } }]);
  });

  it('ludy_email_sequence_pause and ludy_email_campaign_pause take only id and are offered solely to company ludy.engage.write grants', async () => {
    for (const [toolName, command] of [
      ['ludy_email_sequence_pause', 'email.sequence.pause_approved'],
      ['ludy_email_campaign_pause', 'email.campaign.pause_approved'],
    ] as const) {
      const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === toolName);
      expect(tool, toolName).toBeDefined();
      expect(tool?.argsSchema.safeParse({ id }).success, toolName).toBe(true);
      for (const bad of [{}, { id: 'not-a-uuid' }, { id, status: 'paused' }, { id, idempotencyKey: id }]) {
        expect(tool?.argsSchema.safeParse(bad).success, `${toolName} ${JSON.stringify(bad)}`).toBe(false);
      }
      calls.length = 0;
      expect(await tool?.read({ id })).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
      expect(calls).toEqual([{ name: command, input: { payload: { id } } }]);
      for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
        expect(listed(actor).some((t) => t.name === toolName), toolName).toBe(false);
      }
    }
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_email_sequence_draft_propose')).toBe(false);
    }
  });
});

describe('the Chat Commerce direct sales order proposal tool (#12121)', () => {
  const convId = '00000000-0000-4000-8000-000000000021';
  const msgId = '00000000-0000-4000-8000-000000000022';
  const validArgs = {
    conversationId: convId,
    messageId: msgId,
    buyerName: 'Chị Lan',
    buyerPhone: '0912345678',
    buyerAddress: '12 Lê Lợi, Q1',
    currency: 'VND' as const,
    lines: [{ kind: 'item' as const, description: 'Áo thun trắng size M', unit: 'cái', quantity: '2', unitPrice: '250000', vatRate: '10%' }],
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_sales_order_create_direct');

  it('requires conversationId, messageId, and strict lines; refuses unknown keys and hands crm.sales_order.create_direct_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      { ...validArgs, messageId: undefined },
      { ...validArgs, lines: [] },
      { ...validArgs, idempotencyKey: convId },
      { ...validArgs, partyId: 'not-a-uuid' },
      { ...validArgs, sourceChannel: 'zalo_oa' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.sales_order.create_direct_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_sales_order_create_direct')).toBe(false);
    }
  });
});

describe('the Sales Order payment link proposal tool (#12303)', () => {
  const orderId = '00000000-0000-4000-8000-000000000031';
  const convId = '00000000-0000-4000-8000-000000000032';
  const validArgs = {
    orderId,
    conversationId: convId,
    message: 'Dạ em gửi anh/chị đường dẫn xem đơn hàng và thanh toán VietQR ạ.',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_order_send_payment_link');

  it('requires orderId, conversationId, and message; refuses unknown keys and hands crm.sales_order.send_payment_link_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      { ...validArgs, orderId: 'not-a-uuid' },
      { ...validArgs, conversationId: undefined },
      { ...validArgs, message: '' },
      { ...validArgs, token: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.sales_order.send_payment_link_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_order_send_payment_link')).toBe(false);
    }
  });
});

describe('the Service Pack renewal reminder proposal tool (#12506)', () => {
  const packId = '00000000-0000-4000-8000-000000000041';
  const validArgs = {
    packId,
    subject: 'Nhắc gia hạn gói 10 buổi Pilates',
    body: 'Chào anh/chị, gói 10 buổi Pilates hiện còn 2/10 buổi. Mời anh/chị gia hạn gói tiếp theo ạ.',
    createQuote: true,
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_service_pack_send_renewal');

  it('requires packId, enforces strict schema, and hands crm.service_pack.send_renewal_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ packId }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { packId: 'not-a-uuid' },
      { packId, subject: '' },
      { packId, body: '' },
      { packId, extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.service_pack.send_renewal_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_service_pack_send_renewal')).toBe(false);
    }
  });
});

describe('the Group Session waitlist seat-offer proposal tool (#12628)', () => {
  const registrationId = '00000000-0000-4000-8000-000000000042';
  const validArgs = {
    registrationId,
    subject: 'Còn chỗ trống cho Workshop Gốm Thủ Công',
    body: 'Chào bạn, vừa có 1 chỗ trống cho Workshop Gốm Thủ Công. Mời bạn phản hồi để xác nhận giữ chỗ nhé.',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_group_session_send_waitlist_offer');

  it('requires registrationId, enforces strict schema, and hands crm.group_session.send_waitlist_offer_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ registrationId }).success).toBe(false);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { registrationId: 'not-a-uuid' },
      { registrationId, subject: '' },
      { registrationId, body: '' },
      { registrationId, extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.group_session.send_waitlist_offer_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_group_session_send_waitlist_offer')).toBe(false);
    }
  });
});

describe('the Gift Card expiry reminder proposal tool (#12629)', () => {
  const giftCardId = '00000000-0000-4000-8000-000000000042';
  const validArgs = {
    giftCardId,
    subject: 'Nhắc sử dụng thẻ quà tặng sắp hết hạn',
    body: 'Chào anh/chị, thẻ quà tặng của anh/chị còn số dư và sắp hết hạn. Mời anh/chị sử dụng sớm ạ.',
    expectedBalanceAmount: '500000',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_gift_card_send_expiry_reminder');

  it('requires giftCardId, enforces strict schema, and hands crm.gift_card.send_expiry_reminder_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ giftCardId }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { giftCardId: 'not-a-uuid' },
      { giftCardId, subject: '' },
      { giftCardId, body: '' },
      { giftCardId, subject: 'Custom subject', body: 'Custom body' },
      { giftCardId, extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.gift_card.send_expiry_reminder_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_gift_card_send_expiry_reminder')).toBe(false);
    }
  });
});

describe('the Affiliate monthly settlement notice proposal tool (#12847)', () => {
  const affiliatePartnerId = '00000000-0000-4000-8000-000000000047';
  const validArgs = {
    affiliatePartnerId,
    statementMonth: '2026-12',
    subject: 'Bang doi soat hoa hong CTV thang 2026-12',
    body: 'Chao anh/chi, ben em gui bang tong hop hoa hong CTV thang 2026-12 de doi soat a.',
    expectedNetPayableVnd: '350000',
    expectedSettled: false,
    locale: 'vi' as const,
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_affiliate_send_settlement_notice');

  it('requires affiliatePartnerId + statementMonth, enforces strict schema, and hands crm.affiliate.send_settlement_notice_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ affiliatePartnerId, statementMonth: '2026-12' }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { affiliatePartnerId: 'not-a-uuid', statementMonth: '2026-12' },
      { affiliatePartnerId, statementMonth: '2026-13' },
      { affiliatePartnerId, statementMonth: '2026-12', subject: '' },
      { affiliatePartnerId, statementMonth: '2026-12', body: '' },
      { affiliatePartnerId, statementMonth: '2026-12', subject: 'Custom', body: 'Custom body' },
      { affiliatePartnerId, statementMonth: '2026-12', subject: 'Custom', body: 'Custom body', expectedNetPayableVnd: '350000' },
      { affiliatePartnerId, statementMonth: '2026-12', extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.affiliate.send_settlement_notice_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_affiliate_send_settlement_notice')).toBe(false);
    }
  });
});

describe('ludy_crm_lifecycle_send_reminder (#12846, Wave I2)', () => {
  const partyId = '00000000-0000-4000-8000-000000000246';
  const contactPointId = '00000000-0000-4000-8000-000000000247';
  const validArgs = {
    partyId,
    contactPointId,
    kind: 'birthday' as const,
    cycleKey: 'bday:2027',
    dueOn: '2027-06-12',
    subject: 'Chuc mung sinh nhat',
    body: 'Chuc anh/chi sinh nhat vui ve!',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_lifecycle_send_reminder');

  it('requires partyId, contactPointId, kind, cycleKey, dueOn, enforces strict schema, and hands crm.lifecycle.send_reminder_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ partyId, contactPointId, kind: 'birthday', cycleKey: 'bday:2027', dueOn: '2027-06-12' }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { partyId, kind: 'birthday', cycleKey: 'bday:2027', dueOn: '2027-06-12' },
      { partyId: 'not-a-uuid', contactPointId, kind: 'birthday', cycleKey: 'bday:2027', dueOn: '2027-06-12' },
      { partyId, contactPointId: 'not-a-uuid', kind: 'birthday', cycleKey: 'bday:2027', dueOn: '2027-06-12' },
      { partyId, contactPointId, kind: 'unknown', cycleKey: 'bday:2027', dueOn: '2027-06-12' },
      { partyId, contactPointId, kind: 'birthday', cycleKey: '', dueOn: '2027-06-12' },
      { partyId, contactPointId, kind: 'birthday', cycleKey: 'bday:2027', dueOn: 'not-a-date' },
      { ...validArgs, extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.lifecycle.send_reminder_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_lifecycle_send_reminder')).toBe(false);
    }
  });
});

describe('the Restock Waitlist notice proposal tool (#12849)', () => {
  const waitlistId = '00000000-0000-4000-8000-000000000049';
  const validArgs = {
    waitlistId,
    subject: 'Hàng đã về: Combo Cà Phê Phin',
    bodyText: 'Sản phẩm đã mở bán trở lại với giá 199000 VND. Mời bạn đặt ngay trên trang đích.',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_crm_restock_waitlist_send_notice');

  it('requires waitlistId, enforces strict schema, and hands crm.restock_waitlist.send_notice_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('crm');
    expect(tool()?.argsSchema.safeParse({ waitlistId }).success).toBe(true);
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    for (const bad of [
      {},
      { waitlistId: 'not-a-uuid' },
      { waitlistId, subject: '' },
      { waitlistId, bodyText: '' },
      { waitlistId, extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'crm.restock_waitlist.send_notice_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.engage.write', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.engage.write'], 'member'), grant(['ludy.read', 'ludy.ads.draft'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_crm_restock_waitlist_send_notice')).toBe(false);
    }
  });
});

describe('the Outbound Ad Conversions API destination action proposal tool (#13108)', () => {
  const destinationId = '00000000-0000-4000-8000-000000000108';
  const validArgs = {
    destinationId,
    action: 'pause' as const,
    reason: 'Three consecutive delivery failures on Meta CAPI destination.',
  };
  const tool = () => listed(grant(['ludy.read', 'ludy.ads.draft'])).find((t) => t.name === 'ludy_ads_conversion_destination_action');

  it('requires destinationId and action, enforces strict schema, and hands ads.conversion.destination_action_approved the payload', async () => {
    expect(tool()).toBeDefined();
    expect(tool()?.module).toBe('ads');
    expect(tool()?.argsSchema.safeParse(validArgs).success).toBe(true);
    expect(
      tool()?.argsSchema.safeParse({
        destinationId,
        action: 'update_triggers',
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
      }).success,
    ).toBe(true);
    for (const bad of [
      {},
      { destinationId: 'not-a-uuid', action: 'pause' },
      { destinationId, action: 'delete' },
      { destinationId, action: 'pause', extra: 'smuggled' },
    ]) {
      expect(tool()?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await tool()?.read(validArgs)).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'ads.conversion.destination_action_approved', input: { payload: validArgs } }]);
  });

  it('is offered only to company grants with ludy.ads.draft', () => {
    for (const actor of [grant(['ludy.read']), grant(['ludy.read', 'ludy.ads.draft'], 'member'), grant(['ludy.read', 'ludy.engage.write'])]) {
      expect(listed(actor).some((t) => t.name === 'ludy_ads_conversion_destination_action')).toBe(false);
    }
  });
});

describe('the server-prepared campaign launch proposal tool (#13208, Wave K3)', () => {
  const draftId = '00000000-0000-4000-8000-000000013208';
  const tool = () => listed(grant(['ludy.read', 'ludy.ads.draft'])).find((t) => t.name === 'ludy_ads_campaign_launch_propose');

  it('requires only draftId under strict schema, refuses client spend/hash/approval smuggling, and delegates directly to ads.campaign.launch for server preparation', async () => {
    const t = tool();
    expect(t).toBeDefined();
    expect(t?.module).toBe('ads');
    expect(t?.writeScope).toBe('ludy.ads.draft');
    expect(t?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(t?.description).toMatch(/does NOT do this/);
    expect(t?.description).toMatch(/waits in Ludy for a person/);
    expect(t?.description).toMatch(/server-side/);
    expect(t?.argsSchema.safeParse({ draftId }).success).toBe(true);
    for (const bad of [
      {},
      { draftId: 'not-a-uuid' },
      { draftId, amount: '100000' },
      { draftId, maxSpend: '100000' },
      { draftId, planHash: '0'.repeat(64) },
      { draftId, payload: { draftId } },
      { draftId, acceptFailedChecks: true },
      { draftId, approved: true },
    ]) {
      expect(t?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    calls.length = 0;
    expect(await t?.read({ draftId })).toEqual({ proposalId: '00000000-0000-4000-8000-0000000000aa', status: 'pending' });
    expect(calls).toEqual([{ name: 'ads.campaign.launch', input: { draftId } }]);
  });

  it('is offered only to company grants with ludy.ads.draft, never to read-only, engage-write, member-bound, or browser actors', () => {
    for (const actor of [
      grant(['ludy.read']),
      grant(['ludy.read', 'ludy.engage.write']),
      grant(['ludy.read', 'ludy.ads.draft'], 'member'),
      { type: 'user' as const, userId: 'u1', aal: 'aal1' as const },
    ]) {
      expect(listed(actor).some((t) => t.name === 'ludy_ads_campaign_launch_propose')).toBe(false);
    }
    expect(tool()).toBeDefined();
  });
});
