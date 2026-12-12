// SPDX-License-Identifier: AGPL-3.0-only
// The posts an automatic Boost rule may boost (ads W6 slice 2, issue #6539; the rule is ads.autoboost, #6511). The sweep asks Social, as the system, which published posts of ONE Facebook
// Page did at least THRESHOLD times better than that Page's usual within the last N days, and Social answers from what it already stores: the latest counts of each post
// (metric_snapshot) set against the median of the Page's earlier posts, the measure of "a post that does much better than usual" (domain/outperform.ts, #1132). Nothing is ingested for the
// rule and Ads reads no Social table: the caller passes the rule's own Page, threshold and window (read from the rule, never from a person) and gets the post's id and the words it was
// published with, which the sweep passes on to ads.autoboost.run_one. A post is offered only while it is live (not archived), a feed post or a reel (a Story's counts are of another
// kind and last a day), and not one the rule already dealt with (the ids the caller names).
import { sql } from 'kysely';
import { z } from 'zod';
import { ADS_PLAN_LIMITS, boostLinkOf, zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { OUTPERFORM_HISTORY, outperformRatio } from './domain/outperform.ts';

// A threshold is the rule's own, a decimal from 1 to 100 with at most two decimals (ADS_AUTOBOOST threshold).
const zThreshold = z.string().regex(/^(?:[1-9]\d{0,1}(?:\.\d{1,2})?|100(?:\.0{1,2})?)$/);

export const zAutoboostCandidatesInput = z.strictObject({
  pageConnectionId: zId,
  threshold: zThreshold,
  withinDays: z.number().int().min(1).max(30),
  // Posts the rule already dealt with: they are not offered again, so the newest posts that qualify never crowd out the ones not yet seen.
  excludePostIds: z.array(zId).max(500).default([]),
  // The rule's goal needs the post's own https link (the shop's page, post_variant.link_url or post.link_url, never the post's permalink on the platform): a post without one is not
  // offered to launch, it comes back once, marked `skip: 'no_own_link'`, so the sweep can say why nothing was spent on it (#8196).
  requireLink: z.boolean().default(false),
  limit: z.number().int().min(1).max(20).default(10),
});

export interface AutoboostCandidate {
  postId: string;
  variantId: string;
  // The post's own words, cut to the ad's limits: the first line as the headline, the whole text as the primary text.
  headline: string;
  primaryText: string;
  // The post's own https link (its variant's, else the post's). Only where no link is required (the Messages goal) does the post's permalink on the platform stand in; null when there is none.
  linkUrl: string | null;
  // Set only on a post a link goal cannot use because it has no link of its own: it is never launched, the sweep counts it as skipped and logs the reason.
  skip?: 'no_own_link';
  // Times the Page's usual engagement, two decimals.
  ratio: string;
  publishedAt: string;
}

// How many posts without a link of their own are reported back for a link goal (within the limit), so a Page full of them cannot flood the sweep's log.
const SKIPPED_REPORTED = 5;

// How many of the Page's latest published posts are weighed: the window's posts and the history the oldest of them is set against.
const PAGE_POSTS = 200;

const cut = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
};

export const autoboostCandidates = defineQuery({
  name: 'social.autoboost.candidates',
  input: zAutoboostCandidatesInput,
  access: 'system',
  handler: async (ctx, input): Promise<AutoboostCandidate[]> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới đọc được danh sách này');
    const { rows } = await sql<{
      variant_id: string;
      post_id: string;
      body: string;
      external_url: string | null;
      own_link_url: string | null;
      published_at: Date;
      archived: boolean;
      story: boolean;
      metrics: Record<string, number> | null;
      gone: boolean;
      leaving: boolean;
    }>`
      SELECT v.id AS variant_id, v.post_id, coalesce(v.body, p.body, '') AS body, v.external_url,
             -- The link the post was published with: its variant's own, else the post's (a frozen variant keeps what it went out with), as the plan export and the review link read it.
             CASE WHEN v.content_frozen THEN v.link_url ELSE coalesce(v.link_url, p.link_url) END AS own_link_url, v.published_at,
             (p.archived_at IS NOT NULL) AS archived,
             (coalesce(v.settings->>'postType', 'feed') = 'story') AS story,
             s.metrics,
             coalesce(g.gone, false) AS gone,
             (v.remove_requested_at IS NOT NULL OR coalesce(v.settings, '{}'::jsonb) ? 'removeAt') AS leaving
      FROM ludy_social.post_variant v
      JOIN ludy_social.post p ON p.org_id = v.org_id AND p.id = v.post_id
      LEFT JOIN LATERAL (
        SELECT m.metrics FROM ludy_social.metric_snapshot m
        WHERE m.org_id = v.org_id AND m.variant_id = v.id AND m.metrics <> '{}'::jsonb
        ORDER BY m.captured_at DESC, m.id DESC LIMIT 1
      ) s ON true
      -- The platform said the post is gone (its capture is an empty one marked so): the older counts are of a post that no longer exists.
      LEFT JOIN LATERAL (
        SELECT (m.extra->>'gone' = 'true') AS gone FROM ludy_social.metric_snapshot m
        WHERE m.org_id = v.org_id AND m.variant_id = v.id
        ORDER BY m.captured_at DESC, m.id DESC LIMIT 1
      ) g ON true
      WHERE v.org_id = ${ctx.orgId} AND v.channel_connection_id = ${input.pageConnectionId}::uuid AND v.status = 'published' AND v.published_at IS NOT NULL
      ORDER BY v.published_at DESC, v.id DESC
      LIMIT ${PAGE_POSTS}::int`.execute(ctx.trx);
    // The Page's feed posts and reels with counts, newest first, are the history each post is set against (the posts before it).
    const counted = rows.filter((r) => !r.story && r.metrics !== null);
    // The window is days wide, so the application's clock is as good as the database's.
    const since = Date.now() - input.withinDays * 86_400_000;
    const excluded = new Set(input.excludePostIds.map((id) => id.toLowerCase()));
    const threshold = Number(input.threshold);
    const found: Array<AutoboostCandidate & { value: number }> = [];
    const noLink: AutoboostCandidate[] = [];
    counted.forEach((row, index) => {
      if (row.archived || row.gone || row.leaving || excluded.has(row.post_id) || row.published_at.getTime() <= since) return;
      const earlier = counted.slice(index + 1, index + 1 + OUTPERFORM_HISTORY).map((r) => r.metrics as Record<string, number>);
      const ratio = outperformRatio(row.metrics as Record<string, number>, earlier);
      if (ratio === null || ratio < threshold) return;
      const text = row.body.replace(/\r\n?/g, '\n').trim();
      if (text === '') return;
      const first = text.split('\n', 1)[0] as string;
      // A link goal sends people to the post's OWN link; the platform permalink is only for a goal that needs none (#8196: it sent paid traffic back to the post just seen).
      const link = boostLinkOf(row.own_link_url, row.external_url, { allowPermalink: !input.requireLink });
      const candidate: AutoboostCandidate = {
        postId: row.post_id,
        variantId: row.variant_id,
        headline: cut(first.trim(), ADS_PLAN_LIMITS.headlineMax),
        primaryText: cut(text, ADS_PLAN_LIMITS.primaryTextMax),
        linkUrl: link,
        ratio: ratio.toFixed(2),
        publishedAt: row.published_at.toISOString(),
      };
      if (input.requireLink && link === null) noLink.push({ ...candidate, skip: 'no_own_link' });
      else found.push({ ...candidate, value: ratio });
    });
    // The best first, then the newest; at most `limit`.
    found.sort((a, b) => b.value - a.value || b.publishedAt.localeCompare(a.publishedAt));
    // Posts a link goal cannot use follow the ones that may launch, newest first, in what room is left under `limit` (at most SKIPPED_REPORTED): the answer never exceeds the limit asked for.
    const launchable = found.slice(0, input.limit).map(({ value: _value, ...candidate }) => candidate);
    noLink.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    return [...launchable, ...noLink.slice(0, Math.min(SKIPPED_REPORTED, input.limit - launchable.length))];
  },
});

export const autoboostCandidateQueries = [autoboostCandidates];
