// SPDX-License-Identifier: AGPL-3.0-only
// The occasion campaign pack as one proposal (#8177, owner decision 2026-12-12; plan docs/plan/social.md section 3.8). Uy cannot write labels, calendar notes or ideas itself: it proposes the whole pack as ONE
// card (`social.occasion.pack_apply_approved`, scope `ludy.engage.write`), a person approves it once, and it runs as the approver in one Runtime.execute through `social.occasion.pack_apply`, which composes the
// member commands that already exist (`social.label.create`, `social.post.set_labels`, `social.calendar_note.save`, `social.idea.create`), so their limits, channel scope (#1081) and audit apply as when the
// approver does each step. The sealed write context of an MCP grant is not touched.
//
// The payload is strict and bounded and is data a model wrote (tainted on the card): the occasion and its real day (the label name comes from the date rules, never from the payload), at most POSTS ids of
// existing posts to carry the pack's label, at most NOTES calendar notes and at most IDEAS ideas, each text short. At apply time a post that is gone, archived, published, failed or cancelled, or one the approver
// may not use, is skipped and reported; a note or idea the member commands refuse (a limit) is skipped and reported too. The pack is never failed for one stale item.
import { sql } from 'kysely';
import { z } from 'zod';
import { SOCIAL_PACK_OCCASIONS, vietnamDayOf, zApprovedCall, zId } from '@ludy/kernel-contract';
import { requireApprover } from '@ludy/kernel';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { isPackWindowOpen, packLabelName, packOccasionsBetween } from './domain/occasions.ts';
import { MAX_LABELS_PER_POST } from './labels.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const PACK_APPLY_POSTS_MAX = 20;
export const PACK_APPLY_NOTES_MAX = 10;
export const PACK_APPLY_IDEAS_MAX = 10;
const zDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
// One plain line of text a model wrote: no line break or control character, trimmed, never empty.
const zLine = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{C}\u2028\u2029]+$/u, 'one plain line');

export const zPackApply = z.strictObject({
  occasion: z.enum(SOCIAL_PACK_OCCASIONS),
  on: zDay,
  postIds: z.array(zId).max(PACK_APPLY_POSTS_MAX).refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, 'posts repeat').default([]),
  notes: z.array(z.strictObject({ on: zDay, title: zLine(120) })).max(PACK_APPLY_NOTES_MAX).default([]),
  ideas: z.array(z.strictObject({ title: zLine(200), note: zLine(500).optional() })).max(PACK_APPLY_IDEAS_MAX).default([]),
}).refine((v) => packOccasionsBetween(v.on, v.on).some((o) => o.id === v.occasion && o.date === v.on), { message: 'the day is not the occasion\'s day', path: ['on'] });

export interface PackSkip {
  type: 'post' | 'note' | 'idea';
  ref: string;
  reason: string;
}

// The statuses of a post that may still take a label: not yet out, not failed, not cancelled.
const OPEN_POST_STATUSES = ['draft', 'scheduled'] as const;
const DAY_MS = 86_400_000;
// A note may sit within this many days of the occasion's day.
const NOTE_WINDOW_DAYS = 60;

// A refusal the member command raises on purpose (a limit, a scope, a missing row) skips the item; ctx.tryRun rolls back what that one step wrote, so the pack goes on. Anything else (the database, a bug) stops it.
const refused = () => true;

export const occasionPackApply = defineCommand({
  name: 'social.occasion.pack_apply',
  input: zPackApply,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const real = packOccasionsBetween(input.on, input.on).find((o) => o.id === input.occasion && o.date === input.on);
    if (!real) throw new DomainError('OCCASION_DATE_INVALID', 422, 'Ngày này không phải ngày của dịp đã chọn');
    // The same 0 to 21-day window (Vietnam's day) pack_create enforces (#8435): a stale or far-future occasion approval cannot apply on the approver's clock.
    if (!isPackWindowOpen(vietnamDayOf(ctx.now), input.on)) {
      throw new DomainError('OCCASION_DATE_INVALID', 422, 'Chưa đến lúc hoặc đã quá ngày áp dụng bộ bài cho dịp này');
    }
    const name = packLabelName(input.occasion, input.on);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_social.occasion_pack:${ctx.orgId}`}))`.execute(ctx.trx);

    const skipped: PackSkip[] = [];
    // The label and the day's note are made when missing. An org at its label or note limit does not fail the pack: the posts that needed the label are reported as skipped, and the rest still applies.
    const existingLabel = await ctx.trx.selectFrom('ludy_social.label').select('id').where('org_id', '=', ctx.orgId).where(sql<boolean>`lower(name) = lower(${name})`).executeTakeFirst();
    let labelId: string | null = existingLabel ? existingLabel.id : null;
    if (labelId === null) {
      const made = await ctx.tryRun<{ labelId: string }>('social.label.create', { name, color: 'orange' }, { recover: refused });
      labelId = made.status === 'ok' ? made.value.labelId : null;
    }

    const existingNote = await ctx.trx.selectFrom('ludy_social.calendar_note').select('id').where('org_id', '=', ctx.orgId).where('starts_on', '=', input.on).where('ends_on', '=', input.on).where('title', '=', name).executeTakeFirst();
    let noteId: string | null = existingNote ? existingNote.id : null;
    if (noteId === null) {
      const saved = await ctx.tryRun<{ noteId: string }>('social.calendar_note.save', { startsOn: input.on, endsOn: input.on, title: name, color: 'orange' }, { recover: refused });
      if (saved.status === 'ok') noteId = saved.value.noteId;
      else skipped.push({ type: 'note', ref: input.on, reason: 'refused' });
    }

    // Posts: only ones of this org that are still a draft or queued; the label is added to the labels the post has.
    // Locked until the commit, so a post cannot be published between this read and the label going on.
    const posts = input.postIds.length === 0 || labelId === null ? [] : await ctx.trx.selectFrom('ludy_social.post').select(['id', 'status', 'archived_at']).where('org_id', '=', ctx.orgId).where('id', 'in', input.postIds).orderBy('id').forUpdate().execute();
    const byId = new Map(posts.map((p) => [p.id.toLowerCase(), p]));
    const labelled: string[] = [];
    for (const id of input.postIds) {
      if (labelId === null) {
        skipped.push({ type: 'post', ref: id, reason: 'label_unavailable' });
        continue;
      }
      const post = byId.get(id.toLowerCase());
      if (!post) {
        skipped.push({ type: 'post', ref: id, reason: 'not_found' });
        continue;
      }
      if (post.archived_at !== null || !(OPEN_POST_STATUSES as readonly string[]).includes(post.status)) {
        skipped.push({ type: 'post', ref: id, reason: 'not_open' });
        continue;
      }
      const have = await ctx.trx.selectFrom('ludy_social.post_label').select('label_id').where('org_id', '=', ctx.orgId).where('post_id', '=', post.id).execute();
      const ids = have.map((h) => h.label_id);
      if (ids.includes(labelId)) {
        labelled.push(post.id);
        continue;
      }
      if (ids.length >= MAX_LABELS_PER_POST) {
        skipped.push({ type: 'post', ref: id, reason: 'label_limit' });
        continue;
      }
      const done = await ctx.tryRun('social.post.set_labels', { postId: post.id, labelIds: [...ids, labelId] }, { recover: refused });
      if (done.status === 'ok') labelled.push(post.id);
      else skipped.push({ type: 'post', ref: id, reason: 'not_allowed' });
    }

    // Notes near the occasion's day.
    let marks = 0;
    const center = Date.parse(`${input.on}T00:00:00Z`);
    for (const n of input.notes) {
      const at = Date.parse(`${n.on}T00:00:00Z`);
      if (Number.isNaN(at) || !new Date(at).toISOString().startsWith(n.on) || Math.abs(at - center) > NOTE_WINDOW_DAYS * DAY_MS) {
        skipped.push({ type: 'note', ref: n.on, reason: 'out_of_window' });
        continue;
      }
      const saved = await ctx.tryRun('social.calendar_note.save', { startsOn: n.on, endsOn: n.on, title: n.title }, { recover: refused });
      if (saved.status === 'ok') marks++;
      else skipped.push({ type: 'note', ref: n.on, reason: 'refused' });
    }

    // Ideas, marked as the AI's.
    let ideas = 0;
    for (const idea of input.ideas) {
      const made = await ctx.tryRun('social.idea.create', { title: idea.title, ...(idea.note ? { note: idea.note } : {}), origin: 'ai' }, { recover: refused });
      if (made.status === 'ok') ideas++;
      else skipped.push({ type: 'idea', ref: idea.title.slice(0, 40), reason: 'refused' });
    }
    ctx.audit({ occasion: input.occasion, posts_labelled: labelled.length, calendar_marks: marks, ideas_added: ideas, left_out: skipped.length });
    return { labelId, noteId, labelName: name, applied: { posts: labelled.length, notes: marks, ideas }, skipped };
  },
});

// The proposal-only twin: Uy's one card. R2, never runs for a grant: it leaves a pending proposal (tainted) a person approves once, and the approval runs `social.occasion.pack_apply` as the approver.
export const occasionPackApplyApproved = defineCommand({
  name: 'social.occasion.pack_apply_approved',
  input: zApprovedCall(zPackApply),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'social.occasion_pack_apply',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const applied = await ctx.run<Record<string, unknown>>('social.occasion.pack_apply', input.payload);
    ctx.audit({ approved_command: 'social.occasion.pack_apply' });
    return applied;
  },
});

export const occasionPackApplyCommands = [occasionPackApply, occasionPackApplyApproved];
