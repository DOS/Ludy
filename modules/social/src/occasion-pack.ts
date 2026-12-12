// SPDX-License-Identifier: AGPL-3.0-only
// The occasion campaign pack's "Tạo bộ bài" button for a person (#8177, owner decision 2026-12-12; plan docs/plan/social.md section 3.8): `social.occasion.pack_create` sets up the pieces that join one
// occasion's campaign, with no AI and no model call, so it works with AI off: the pack's Social label (`Tết 2027`), a mark on the calendar on the occasion's day and, when no post carries the label yet, three
// draft outlines (a teaser, the offer, a last call) on the first usable channel, each labelled. Nothing is sent or scheduled: a draft still goes through review and approval like any post. The same command is
// safe to press twice: the label and the mark are found by name, and a pack that already has a post makes no more.
//
// It composes the member commands that already exist (`social.label.create`, `social.calendar_note.save`, `social.post.create`, `social.post.set_labels`) through `ctx.run`, so their limits, channel scope (#1081)
// and audit apply as when a person does each step. The day must be the occasion's real day (from the date rules of occasions.ts), so the label name cannot be made to say anything else.
import { sql } from 'kysely';
import { z } from 'zod';
import { SOCIAL_PACK_OCCASIONS, vietnamDayOf } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { channelScope, connectionInScope } from './channel-access.ts';
import { PROVIDERS } from './domain/channels.ts';
import { PACK_LEAD_DAYS, daysBetween, packLabelName, packOccasionsBetween } from './domain/occasions.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// The three outlines, by occasion name: a title and a short body a person rewrites. Fixed Vietnamese text, never model output.
export const PACK_OUTLINES: ReadonlyArray<{ key: 'teaser' | 'offer' | 'last_call'; title: (name: string) => string; body: (name: string) => string }> = [
  { key: 'teaser', title: (name) => `${name}: bài báo trước`, body: (name) => `Dàn ý bài báo trước ${name}:\n- Mở đầu: nói ${name} sắp đến và bạn đang chuẩn bị gì.\n- Gợi ý ưu đãi sắp ra mắt.\n- Mời khách theo dõi để không bỏ lỡ.` },
  { key: 'offer', title: (name) => `${name}: bài giới thiệu ưu đãi`, body: (name) => `Dàn ý bài ưu đãi ${name}:\n- Ưu đãi gì, cho ai, đến ngày nào.\n- Hai hoặc ba lý do nên mua ngay.\n- Cách đặt hàng.` },
  { key: 'last_call', title: (name) => `${name}: bài nhắc lần cuối`, body: (name) => `Dàn ý bài nhắc lần cuối ${name}:\n- Còn bao lâu nữa là hết ưu đãi.\n- Nhắc lại ưu đãi trong một câu.\n- Lời kêu gọi đặt hàng ngay.` },
];

export const zOccasionPackCreate = z.strictObject({
  occasion: z.enum(SOCIAL_PACK_OCCASIONS),
  on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const occasionPackCreate = defineCommand({
  name: 'social.occasion.pack_create',
  input: zOccasionPackCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    // The day must be the occasion's own day: the label name comes from the date rules, never from the caller.
    const real = packOccasionsBetween(input.on, input.on).find((o) => o.id === input.occasion && o.date === input.on);
    if (!real) throw new DomainError('OCCASION_DATE_INVALID', 422, 'Ngày này không phải ngày của dịp đã chọn');
    // The same window the button has: from the day itself back to PACK_LEAD_DAYS before it, in Vietnam's day. A day long past or a year away is refused, so a client cannot make labels for any year.
    const away = daysBetween(vietnamDayOf(ctx.now), input.on);
    if (away < 0 || away > PACK_LEAD_DAYS) throw new DomainError('OCCASION_DATE_INVALID', 422, 'Chưa đến lúc hoặc đã quá ngày tạo bộ bài cho dịp này');
    const name = packLabelName(input.occasion, input.on);

    // One pack setup at a time per org, so a second press waits and then finds what the first made.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_social.occasion_pack:${ctx.orgId}`}))`.execute(ctx.trx);

    const existingLabel = await ctx.trx.selectFrom('ludy_social.label').select('id').where('org_id', '=', ctx.orgId).where(sql<boolean>`lower(name) = lower(${name})`).executeTakeFirst();
    const labelId = existingLabel ? existingLabel.id : (await ctx.run<{ labelId: string }>('social.label.create', { name, color: 'orange' })).labelId;

    const existingNote = await ctx.trx
      .selectFrom('ludy_social.calendar_note')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('starts_on', '=', input.on)
      .where('ends_on', '=', input.on)
      .where('title', '=', name)
      .executeTakeFirst();
    const noteId = existingNote ? existingNote.id : (await ctx.run<{ noteId: string }>('social.calendar_note.save', { startsOn: input.on, endsOn: input.on, title: name, color: 'orange' })).noteId;

    // Archived posts do not count: archiving the drafts lets the pack be made again.
    const labelled = await ctx.trx
      .selectFrom('ludy_social.post_label as pl')
      .innerJoin('ludy_social.post as p', (j) => j.onRef('p.org_id', '=', 'pl.org_id').onRef('p.id', '=', 'pl.post_id').on('p.archived_at', 'is', null))
      .select('pl.id')
      .where('pl.org_id', '=', ctx.orgId)
      .where('pl.label_id', '=', labelId)
      .limit(1)
      .executeTakeFirst();
    const postIds: string[] = [];
    if (!labelled) {
      // The first channel of a kind Social posts to that is not revoked, expired or broken and that this person may use.
      const scope = await channelScope(ctx);
      const channel = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .where('provider', 'in', [...PROVIDERS])
        .where(connectionInScope(scope, 'id'))
        .orderBy('display_name')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      if (channel) {
        for (const outline of PACK_OUTLINES) {
          const created = await ctx.run<{ postId: string }>('social.post.create', { title: outline.title(name), body: outline.body(name), channels: [{ connectionId: channel.id }] });
          await ctx.run('social.post.set_labels', { postId: created.postId, labelIds: [labelId] });
          postIds.push(created.postId);
        }
      }
    }
    return { labelId, noteId, postIds, labelName: name };
  },
});

export const occasionPackCommands = [occasionPackCreate];
