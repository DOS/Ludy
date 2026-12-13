// SPDX-License-Identifier: AGPL-3.0-only
// The automatic Boost sweep (ads W6 slice 2, issue #6539; per-org fan-out #6832; the rule is #6511, plan docs/plan/ads-write.md W6). The hourly ads sweep queues one stately job per eligible org, and each job runs as the system to decide WHICH
// posts to offer to a rule; whether money moves is decided by `ads.autoboost.run_one` alone, in one transaction under the org's lock, and by the database behind it. Per rule that is on:
//   1. `ads.autoboost.due` gives the rules whose approval still stands, with the values the approval froze (the Page, the threshold, the window) and the posts already dealt with;
//   2. `social.autoboost.candidates` gives, from what Social already stores, the posts of THAT Page that did at least the rule's threshold times better than the Page's usual within the rule's
//      window, with the words they were published with: nothing the caller or a person typed reaches the boost, and Ads reads no Social table;
//   3. `ads.autoboost.run_one` runs each one. The posts' own words launch as they are: this sweep never rewords (`aiWorded` stays false); a creative the AI coworker rewords is a later step and
//      is always a draft a person approves (the command refuses to launch it). The rule works on the threshold alone, with AI off.
//   4. A post that went over its rule's cap waits for a person: `ads.autoboost.waiting` lists those whose draft was never asked about, and `kernel.proposal.request_system` files an
//      ordinary `ads.campaign.launch` approval for each, an Inbox item that an owner or an admin approves like any launch (part 2b). The sweep spends nothing in this step.
// A rule's refusals stop its run (the rule is off, the switches are off, the account is not ready, an account or org cap is reached): offering more posts could not change the answer.
// Ids and codes only are logged; no post's words are.
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { AdsAutoboostDueRule, AdsAutoboostRun } from '@ludy/kernel-contract';
import { jobKey } from './job-keys.ts';
import { QUEUES } from './jobs-schema.ts';

const SYSTEM = { type: 'system' as const, component: 'ads' };

// Posts one run of a rule looks at; the rest wait for the next sweep (the best come first).
export const AUTOBOOST_PER_RULE = 10;

// Retries for one org's automatic Boost job on transient DB failures.
export const ADS_AUTOBOOST_RETRY_LIMIT = 3;

export interface AdsAutoboostJob {
  orgId: string;
}

export interface AdsAutoboostQueueSender {
  send(
    name: string,
    data: AdsAutoboostJob,
    options: { singletonKey: string; retryLimit: number; retryDelay: number; retryBackoff: boolean },
  ): Promise<string | null>;
}

// Enqueues one stately automatic Boost job per unique org with an org-scoped singletonKey so overlapping sweeps coalesce and one slow or failing org never delays the rest (#6832).
export async function enqueueAdsAutoboostOrgs(boss: AdsAutoboostQueueSender, orgIds: Iterable<string>): Promise<number> {
  let queued = 0;
  for (const orgId of new Set(orgIds)) {
    const id = await boss.send(QUEUES.adsAutoboost, { orgId }, {
      singletonKey: jobKey(orgId, QUEUES.adsAutoboost, 'sweep'),
      retryLimit: ADS_AUTOBOOST_RETRY_LIMIT,
      retryDelay: 30,
      retryBackoff: true,
    });
    if (id !== null) queued++;
  }
  return queued;
}

// A refusal after which more posts cannot be launched in this run.
const STOPS: ReadonlySet<string> = new Set(['rule_off', 'switches_off', 'account_not_ready', 'account_cap']);

export interface AdsAutoboostTally {
  rules: number;
  offered: number;
  launched: number;
  waiting: number;
  skipped: number;
  failed: number;
  // The Inbox items filed for posts that went over their cap.
  asked: number;
}

interface Candidate {
  postId: string;
  headline: string;
  primaryText: string;
  linkUrl: string | null;
  // A post a link goal cannot use for lack of a link of its own (#8196): never launched, counted as skipped and logged once.
  skip?: 'no_own_link';
}

// The posts already reported as skipped for want of a link, so the log says it once per process and not at every sweep.
const reportedNoLink = new Set<string>();
const REPORTED_NO_LINK_MAX = 1000;

// The database failed in a way that passes: left to the next sweep, which asks again (nothing was written by the call that failed).
const passing = (error: unknown): boolean => error instanceof DomainError && (error.code === 'RETRY' || error.code === 'OVERLOADED' || error.code === 'INTERNAL');

export async function runAdsAutoboostForOrg(deps: { runtime: Runtime }, orgId: string): Promise<AdsAutoboostTally> {
  const options = { actor: SYSTEM, orgId };
  const tally: AdsAutoboostTally = { rules: 0, offered: 0, launched: 0, waiting: 0, skipped: 0, failed: 0, asked: 0 };
  let rules: AdsAutoboostDueRule[];
  try {
    rules = await deps.runtime.query<AdsAutoboostDueRule[]>('ads.autoboost.due', {}, options);
  } catch (error) {
    // Ads is off for the org (the app gate) or the read failed: no rule runs now.
    if (error instanceof DomainError && !passing(error)) return tally;
    throw error;
  }
  // A failure that passes ends only the rule it hit; the other rules still run, and the first such failure is raised at the end so the sweep logs it and the next sweep asks again.
  let deferred: unknown = null;
  for (const rule of rules) {
    tally.rules++;
    let candidates: Candidate[];
    try {
      candidates = await deps.runtime.query<Candidate[]>(
        'social.autoboost.candidates',
        {
          pageConnectionId: rule.pageConnectionId,
          threshold: rule.threshold,
          withinDays: rule.withinDays,
          excludePostIds: rule.handledPostIds,
          // A goal other than messages needs the post's own https link: a post without one is refused by the plan every sweep and would hold a slot the others could use.
          requireLink: rule.goal !== 'messages',
          limit: AUTOBOOST_PER_RULE,
        },
        options,
      );
    } catch (error) {
      // Social is off for the org, or the Page is gone: nothing to offer this rule now.
      if (error instanceof DomainError && !passing(error)) continue;
      deferred ??= error;
      continue;
    }
    ruleRun: for (const post of candidates) {
      if (post.skip === 'no_own_link') {
        tally.skipped++;
        const key = `${rule.ruleId}:${post.postId}`;
        if (!reportedNoLink.has(key)) {
          // Bounded: a long-running process forgets the oldest reports and may log a post again, rather than hold every rule and post pair for ever.
          if (reportedNoLink.size >= REPORTED_NO_LINK_MAX) reportedNoLink.clear();
          reportedNoLink.add(key);
          console.warn(`[ads-autoboost] ${orgId}: rule ${rule.ruleId} skipped post ${post.postId}: no_own_link (the post has no https link of its own; the permalink would send the paid traffic back to the post)`);
        }
        continue;
      }
      // Belt and braces: a link goal never launches without a link of its own, whatever Social answered.
      if (rule.goal !== 'messages' && post.linkUrl === null) {
        tally.skipped++;
        continue;
      }
      tally.offered++;
      let done: AdsAutoboostRun;
      try {
        done = await deps.runtime.execute<AdsAutoboostRun>(
          'ads.autoboost.run_one',
          { ruleId: rule.ruleId, postId: post.postId, creative: { headline: post.headline, primaryText: post.primaryText }, linkUrl: post.linkUrl, aiWorded: false },
          options,
        );
      } catch (error) {
        if (error instanceof DomainError && !passing(error)) {
          // The run refused this post (a rule that changed meanwhile, a plan the rules refuse): the next post may still go.
          tally.failed++;
          console.warn(`[ads-autoboost] ${orgId}: rule ${rule.ruleId} refused post ${post.postId}: ${error.code}`);
          continue;
        }
        deferred ??= error;
        break ruleRun;
      }
      if (done.outcome === 'launched') tally.launched++;
      else if (done.outcome === 'needs_approval') tally.waiting++;
      else {
        tally.skipped++;
        if (STOPS.has(done.reason)) break;
      }
    }
  }
  // The posts that went over their cap and wait for a person each get one Inbox item (at most 20 a sweep; the rest wait for the next).
  try {
    const waiting = await deps.runtime.query<Array<{ postId: string; draftId: string }>>('ads.autoboost.waiting', {}, options);
    for (const item of waiting) {
      try {
        await deps.runtime.execute('kernel.proposal.request_system', { command: 'ads.campaign.launch', input: { draftId: item.draftId } }, options);
        tally.asked++;
      } catch (error) {
        if (error instanceof DomainError && !passing(error)) {
          // The draft cannot be asked about now (its flight has passed, the plan is no longer valid, a request exists): left for a person to submit by hand.
          console.warn(`[ads-autoboost] ${orgId}: no Inbox item for post ${item.postId}: ${error.code}`);
          continue;
        }
        deferred ??= error;
      }
    }
  } catch (error) {
    if (error instanceof DomainError && !passing(error)) {
      console.warn(`[ads-autoboost] ${orgId}: waiting list refused: ${error.code}`);
    } else {
      deferred ??= error;
    }
  }
  if (deferred !== null) throw deferred;
  return tally;
}
