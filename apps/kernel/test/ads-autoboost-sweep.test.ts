// SPDX-License-Identifier: AGPL-3.0-only
// The automatic Boost sweep's worker side (ads W6 slice 2, #6539): per org it reads the rules that may run, asks Social for the posts of each rule's own Page that qualify, and offers each to
// ads.autoboost.run_one with the post's own words and `aiWorded: false`; it stops a rule's run at a refusal no other post could change, counts what each run did, and leaves a failure that
// passes to the next sweep. The runtime is a fake here: what the commands decide is the DB suite's (ads-autoboost.db.test.ts, social-autoboost-candidates.db.test.ts).
import { describe, expect, it, vi } from 'vitest';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { AdsAutoboostDueRule, AdsAutoboostRun } from '@ludy/kernel-contract';
import { ADS_AUTOBOOST_RETRY_LIMIT, AUTOBOOST_PER_RULE, enqueueAdsAutoboostOrgs, runAdsAutoboostForOrg } from '../src/ads-autoboost.ts';
import { jobKey } from '../src/job-keys.ts';
import { QUEUES } from '../src/jobs-schema.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const rule = (n: number, handled: string[] = []): AdsAutoboostDueRule => ({
  ruleId: `00000000-0000-4000-8000-00000000000${n}`,
  pageConnectionId: `22222222-2222-4222-8222-22222222222${n}`,
  goal: 'traffic',
  threshold: '2.5',
  withinDays: 7,
  handledPostIds: handled,
});
const post = (n: number) => ({ postId: `33333333-3333-4333-8333-33333333333${n}`, variantId: `44444444-4444-4444-8444-44444444444${n}`, headline: `Tiêu đề ${n}`, primaryText: `Nội dung ${n}`, linkUrl: `https://example.com/${n}` as string | null });

function fake(opts: {
  rules?: AdsAutoboostDueRule[] | Error;
  candidates?: (input: Record<string, unknown>) => unknown[] | Error;
  run?: (input: Record<string, unknown>) => AdsAutoboostRun | Error;
  // The posts that went over their cap and wait for a person, and what filing an Inbox item for one answers.
  waiting?: Array<{ postId: string; draftId: string }> | Error;
  ask?: (input: Record<string, unknown>) => { proposalId: string } | Error;
}) {
  const query = vi.fn(async (name: string, input: Record<string, unknown>) => {
    const answer = name === 'ads.autoboost.due' ? (opts.rules ?? []) : name === 'ads.autoboost.waiting' ? (opts.waiting ?? []) : (opts.candidates?.(input) ?? []);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const execute = vi.fn(async (name: string, input: Record<string, unknown>) => {
    const answer =
      name === 'kernel.proposal.request_system' ? (opts.ask?.(input) ?? { proposalId: 'p1' }) : (opts.run?.(input) ?? ({ outcome: 'skipped', reason: 'post_boosted' } as AdsAutoboostRun));
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { runtime: { query, execute } as unknown as Runtime, query, execute };
}

const launched = (n: number): AdsAutoboostRun => ({ outcome: 'launched', draftId: `d${n}`, launchId: `l${n}`, amount: '300000', currency: 'VND' });
const waiting = (n: number): AdsAutoboostRun => ({ outcome: 'needs_approval', draftId: `d${n}`, amount: '300000', currency: 'VND' });

describe('runAdsAutoboostForOrg (#6539)', () => {
  it('does nothing when no rule may run', async () => {
    const f = fake({ rules: [] });
    expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toEqual({ rules: 0, offered: 0, launched: 0, waiting: 0, skipped: 0, failed: 0, asked: 0 });
    expect(f.execute).not.toHaveBeenCalled();
    // The rules, then the posts waiting for a person (none).
    expect(f.query).toHaveBeenCalledTimes(2);
  });

  it("asks Social with the rule's own Page, threshold and window and the posts already dealt with, as the system", async () => {
    const f = fake({ rules: [rule(1, ['55555555-5555-4555-8555-555555555555'])] });
    await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG);
    expect(f.query).toHaveBeenNthCalledWith(2, 'social.autoboost.candidates', { pageConnectionId: rule(1).pageConnectionId, threshold: '2.5', withinDays: 7, excludePostIds: ['55555555-5555-4555-8555-555555555555'], requireLink: true, limit: AUTOBOOST_PER_RULE }, { actor: { type: 'system', component: 'ads' }, orgId: ORG });
  });

  it("offers each post with only its own words, never reworded, and counts what each run did", async () => {
    const runs = [launched(1), waiting(2), { outcome: 'skipped', reason: 'post_boosted' } as AdsAutoboostRun];
    const f = fake({ rules: [rule(1)], candidates: () => [post(1), post(2), post(3)], run: (input) => runs[[post(1), post(2), post(3)].findIndex((p) => p.postId === input.postId)] as AdsAutoboostRun });
    expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toEqual({ rules: 1, offered: 3, launched: 1, waiting: 1, skipped: 1, failed: 0, asked: 0 });
    expect(f.execute).toHaveBeenNthCalledWith(
      1,
      'ads.autoboost.run_one',
      { ruleId: rule(1).ruleId, postId: post(1).postId, creative: { headline: 'Tiêu đề 1', primaryText: 'Nội dung 1' }, linkUrl: 'https://example.com/1', aiWorded: false },
      { actor: { type: 'system', component: 'ads' }, orgId: ORG },
    );
    expect(f.execute).toHaveBeenNthCalledWith(2, 'ads.autoboost.run_one', expect.objectContaining({ postId: post(2).postId, linkUrl: 'https://example.com/2', aiWorded: false }), expect.anything());
  });

  it('never launches a link goal on a post without a link of its own, counts it as skipped and says why once (#8196)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const noLink = { ...post(2), linkUrl: null, skip: 'no_own_link' as const };
      const f = fake({ rules: [rule(1)], candidates: () => [post(1), noLink], run: () => launched(1) });
      expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toMatchObject({ offered: 1, launched: 1, skipped: 1 });
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.execute).toHaveBeenCalledWith('ads.autoboost.run_one', expect.objectContaining({ postId: post(1).postId }), expect.anything());
      expect(warn.mock.calls.flat().join(' ')).toContain('no_own_link');
      // The same post at the next sweep is skipped again but not logged again.
      const before = warn.mock.calls.length;
      await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG);
      expect(warn.mock.calls.length).toBe(before);
      // Whatever Social answered, a link goal with no link at all is not offered to the command.
      const bare = fake({ rules: [rule(1)], candidates: () => [{ ...post(3), linkUrl: null }], run: () => launched(3) });
      expect(await runAdsAutoboostForOrg({ runtime: bare.runtime }, ORG)).toMatchObject({ offered: 0, skipped: 1 });
      expect(bare.execute).not.toHaveBeenCalled();
      // The Messages goal needs no link.
      const messages = fake({ rules: [{ ...rule(1), goal: 'messages' }], candidates: () => [{ ...post(3), linkUrl: null }], run: () => launched(3) });
      expect(await runAdsAutoboostForOrg({ runtime: messages.runtime }, ORG)).toMatchObject({ offered: 1, launched: 1 });
    } finally {
      warn.mockRestore();
    }
  });

  it('stops a rule at a refusal no other post could change, and goes on to the next rule', async () => {
    for (const reason of ['rule_off', 'switches_off', 'account_not_ready', 'account_cap'] as const) {
      const f = fake({ rules: [rule(1), rule(2)], candidates: () => [post(1), post(2)], run: () => ({ outcome: 'skipped', reason }) });
      expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toMatchObject({ rules: 2, offered: 2, skipped: 2 });
      // One call per rule, not per post.
      expect(f.execute).toHaveBeenCalledTimes(2);
    }
    // A refusal about the post itself goes on to the next post.
    const f = fake({ rules: [rule(1)], candidates: () => [post(1), post(2)], run: () => ({ outcome: 'skipped', reason: 'plan_refused' }) });
    expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toMatchObject({ offered: 2, skipped: 2 });
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it('counts a post the command refused and goes on, but leaves a failure that passes to the next sweep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const refused = fake({ rules: [rule(1)], candidates: () => [post(1), post(2)], run: (input) => (input.postId === post(1).postId ? new DomainError('ADS_DRAFT_INVALID', 422, 'x') : launched(2)) });
      expect(await runAdsAutoboostForOrg({ runtime: refused.runtime }, ORG)).toMatchObject({ offered: 2, failed: 1, launched: 1 });
      for (const code of ['RETRY', 'OVERLOADED', 'INTERNAL']) {
        const passing = fake({ rules: [rule(1)], candidates: () => [post(1)], run: () => new DomainError(code, 503, 'x') });
        await expect(runAdsAutoboostForOrg({ runtime: passing.runtime }, ORG)).rejects.toMatchObject({ code });
      }
      // The log names the rule, the post and the code, never the words.
      expect(warn.mock.calls.flat().join(' ')).not.toContain('Nội dung');
    } finally {
      warn.mockRestore();
    }
  });

  it('reads nothing for an org whose Ads or Social is off, and does not let one rule block the next', async () => {
    const off = fake({ rules: new DomainError('APP_OFF', 403, 'x') });
    expect(await runAdsAutoboostForOrg({ runtime: off.runtime }, ORG)).toMatchObject({ rules: 0, offered: 0 });
    let calls = 0;
    const social = fake({ rules: [rule(1), rule(2)], candidates: () => (calls++ === 0 ? new DomainError('APP_OFF', 403, 'x') : [post(1)]), run: () => launched(1) });
    expect(await runAdsAutoboostForOrg({ runtime: social.runtime }, ORG)).toMatchObject({ rules: 2, offered: 1, launched: 1 });
    // A failure that passes ends only the rule it hit: the next rule still runs, and the failure is raised at the end for the next sweep to ask again.
    let asks = 0;
    const flaky = fake({ rules: [rule(1), rule(2)], candidates: () => (asks++ === 0 ? new DomainError('INTERNAL', 500, 'x') : [post(1)]), run: () => launched(1) });
    await expect(runAdsAutoboostForOrg({ runtime: flaky.runtime }, ORG)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(flaky.execute).toHaveBeenCalledTimes(1);
    // A read that fails in a way that passes is left to the next sweep.
    const failing = fake({ rules: new DomainError('RETRY', 503, 'x') });
    await expect(runAdsAutoboostForOrg({ runtime: failing.runtime }, ORG)).rejects.toMatchObject({ code: 'RETRY' });
  });

  it('files one Inbox item for each post that waits for a person, as the system, and never anything else', async () => {
    const f = fake({ waiting: [{ postId: post(1).postId, draftId: 'draft-1' }, { postId: post(2).postId, draftId: 'draft-2' }] });
    expect(await runAdsAutoboostForOrg({ runtime: f.runtime }, ORG)).toMatchObject({ asked: 2, offered: 0 });
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenNthCalledWith(1, 'kernel.proposal.request_system', { command: 'ads.campaign.launch', input: { draftId: 'draft-1' } }, { actor: { type: 'system', component: 'ads' }, orgId: ORG });
    // The waiting list is read even when no rule is due (the rule may have run its last post and then been switched off).
    expect(f.query).toHaveBeenCalledWith('ads.autoboost.waiting', {}, { actor: { type: 'system', component: 'ads' }, orgId: ORG });
  });

  it('leaves a draft it cannot ask about to a person, goes on with the next, and raises a failure that passes after the others were filed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let calls = 0;
      const refused = fake({ waiting: [{ postId: post(1).postId, draftId: 'a' }, { postId: post(2).postId, draftId: 'b' }], ask: () => (calls++ === 0 ? new DomainError('ADS_DRAFT_INVALID', 422, 'x') : { proposalId: 'p' }) });
      expect(await runAdsAutoboostForOrg({ runtime: refused.runtime }, ORG)).toMatchObject({ asked: 1 });
      expect(warn.mock.calls.flat().join(' ')).toContain('ADS_DRAFT_INVALID');
      let again = 0;
      const flaky = fake({ waiting: [{ postId: post(1).postId, draftId: 'a' }, { postId: post(2).postId, draftId: 'b' }], ask: () => (again++ === 0 ? new DomainError('RETRY', 409, 'x') : { proposalId: 'p' }) });
      await expect(runAdsAutoboostForOrg({ runtime: flaky.runtime }, ORG)).rejects.toMatchObject({ code: 'RETRY' });
      expect(flaky.execute).toHaveBeenCalledTimes(2);
      const reading = fake({ waiting: new DomainError('APP_OFF', 403, 'x') });
      expect(await runAdsAutoboostForOrg({ runtime: reading.runtime }, ORG)).toMatchObject({ asked: 0 });
      expect(warn.mock.calls.flat().join(' ')).toContain('APP_OFF');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('enqueueAdsAutoboostOrgs (#6832)', () => {
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';

  it('queues one job per unique org with a deterministic org-scoped singletonKey and retry policy', async () => {
    const send = vi.fn(async (_name: string, data: { orgId: string }) => `job-${data.orgId}`);
    const queued = await enqueueAdsAutoboostOrgs({ send }, [ORG_A, ORG_B, ORG_A]);
    expect(queued).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, QUEUES.adsAutoboost, { orgId: ORG_A }, {
      singletonKey: jobKey(ORG_A, QUEUES.adsAutoboost, 'sweep'),
      retryLimit: ADS_AUTOBOOST_RETRY_LIMIT,
      retryDelay: 30,
      retryBackoff: true,
    });
    expect(send).toHaveBeenNthCalledWith(2, QUEUES.adsAutoboost, { orgId: ORG_B }, {
      singletonKey: jobKey(ORG_B, QUEUES.adsAutoboost, 'sweep'),
      retryLimit: ADS_AUTOBOOST_RETRY_LIMIT,
      retryDelay: 30,
      retryBackoff: true,
    });
  });

  it('counts only newly accepted jobs when pg-boss coalesces an already-queued org', async () => {
    const send = vi.fn(async (_name: string, data: { orgId: string }) => (data.orgId === ORG_A ? null : `job-${data.orgId}`));
    expect(await enqueueAdsAutoboostOrgs({ send }, [ORG_A, ORG_B])).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('queues nothing when no org is eligible', async () => {
    const send = vi.fn(async () => 'job-1');
    expect(await enqueueAdsAutoboostOrgs({ send }, [])).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});
