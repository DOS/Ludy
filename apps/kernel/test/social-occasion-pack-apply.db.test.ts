// SPDX-License-Identifier: AGPL-3.0-only
// The occasion campaign pack as ONE proposal (#8177, owner decision 2026-12-12): Uy proposes the whole pack (the pack label on its draft posts, calendar notes, ideas) as one tainted card, a person approves it
// once and it runs as the approver. Pinned: the call changes nothing; the approval does everything once; a post that is gone, archived or published by then is skipped and reported while the rest still applies;
// a day that is not the occasion's refuses and leaves the proposal pending; the payload bounds; a person or a grant cannot run the commands directly; a newer pending pack for the same occasion and day of the same
// grant replaces the older one. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOrg, sweepMcpProposalNotices, upsertIdentity } from '@ludy/kernel';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const TWIN = 'social.occasion.pack_apply_approved';
// 8/3 falls on 8 March every year: a day the date rules know for the pack.
const DAY = '2027-03-08';
const LABEL = '8/3 2027';

suite('the occasion pack apply proposal (#8177)', () => {
  let h: Harness;
  let connectionId = '';
  beforeAll(async () => {
    h = await startHarness('pack_apply');
    connectionId = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)", [h.orgId, connectionId, `acct-${randomUUID()}`, h.owner]);
  }, 300_000);
  afterAll(async () => {
    await h?.stop();
  });

  // Only Date is faked so PostgreSQL connection timers and grant expiry (checked on DB clock_timestamp) stay real while ctx.now and hasFreshMfa follow business time (#8435).
  const today = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  const owner = () => h.person(h.owner);
  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: owner(), orgId: h.orgId });
  const draft = async (body = 'Bài khuyến mãi 8/3') => (await exec<{ postId: string }>('social.post.create', { body, channels: [{ connectionId }] })).postId;
  const labelledPosts = async (name = LABEL) =>
    (await h.q<{ post_id: string }>('SELECT pl.post_id FROM ludy_social.post_label pl JOIN ludy_social.label l ON l.org_id = pl.org_id AND l.id = pl.label_id WHERE pl.org_id = $1 AND l.name = $2 ORDER BY pl.post_id', [h.orgId, name])).rows.map((r) => r.post_id).sort();
  const count = async (sql: string, params: unknown[] = []) => (await h.q<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, [h.orgId, ...params])).rows[0]?.n ?? 0;
  const pass = () => sweepMcpProposalNotices({ runtime: h.worker, workerDb: h.workerDb });
  const status = async (id: string) => (await h.proposal(id)).status;

  it('waits as a tainted proposal, changes nothing, then applies the whole pack once on approval and reports what it skipped', async () => {
    today('2027-02-20T05:00:00Z');
    const [p1, p2, p3, p4] = [await draft('Bài một'), await draft('Bài hai'), await draft('Bài ba (đã đăng)'), await draft('Bài bốn (đã lưu trữ)')];
    await h.q("UPDATE ludy_social.post SET status = 'published' WHERE org_id = $1 AND id = $2", [h.orgId, p3]);
    await h.q('UPDATE ludy_social.post SET archived_at = now(), archived_by = $3 WHERE org_id = $1 AND id = $2', [h.orgId, p4, h.owner]);
    const { actor } = await h.grant();
    const missing = randomUUID();
    const payload = {
      occasion: 'women_day',
      on: DAY,
      postIds: [p1, p2, p3, p4, missing],
      notes: [
        { on: '2027-03-01', title: 'Bắt đầu khuyến mãi 8/3' },
        { on: '2027-09-01', title: 'Quá xa ngày lễ' },
      ],
      ideas: [{ title: 'Quà tặng cho mẹ', note: 'Hộp quà nhỏ' }, { title: 'Giảm giá cho khách nữ' }],
    };
    const made = await h.propose(actor, TWIN, payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: TWIN, kind: 'social.occasion_pack_apply', tainted: true });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    // Nothing exists until a person approves.
    expect(await h.ran('social.occasion.pack_apply')).toBe(0);
    expect(await labelledPosts()).toEqual([]);
    expect(await count('ludy_social.label WHERE org_id = $1 AND name = $2', [LABEL])).toBe(0);
    expect(await count('ludy_social.idea WHERE org_id = $1')).toBe(0);

    await h.approve(made.proposalId);
    expect(await status(made.proposalId)).toBe('executed');
    expect(await h.executions('social.occasion.pack_apply', made.proposalId)).toBe(1);
    // The label is on the two open drafts only; the published, the archived and the unknown post are left alone.
    expect(await labelledPosts()).toEqual([p1, p2].sort());
    // One label, the day's calendar note and the in-window note; the far note is skipped. The ideas are the AI's.
    expect(await count('ludy_social.label WHERE org_id = $1 AND name = $2', [LABEL])).toBe(1);
    expect(await count('ludy_social.calendar_note WHERE org_id = $1 AND title = $2 AND starts_on = $3', [LABEL, DAY])).toBe(1);
    expect(await count('ludy_social.calendar_note WHERE org_id = $1 AND title = $2', ['Bắt đầu khuyến mãi 8/3'])).toBe(1);
    expect(await count('ludy_social.calendar_note WHERE org_id = $1 AND title = $2', ['Quá xa ngày lễ'])).toBe(0);
    expect(await count("ludy_social.idea WHERE org_id = $1 AND origin = 'ai'")).toBe(2);
    const result = (await h.proposal(made.proposalId)).result as { applied?: { posts: number; notes: number; ideas: number }; skipped?: Array<{ type: string; reason: string }> } | null;
    expect(result?.applied).toEqual({ posts: 2, notes: 1, ideas: 2 });
    expect(result?.skipped?.map((s) => `${s.type}:${s.reason}`).sort()).toEqual(['note:out_of_window', 'post:not_found', 'post:not_open', 'post:not_open']);
    // A second approval finds nothing to approve.
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions('social.occasion.pack_apply', made.proposalId)).toBe(1);
  });

  it('skips a post id of another org and never labels it', async () => {
    today('2027-02-20T05:00:00Z');
    const stranger = await upsertIdentity(h.db, { issuer: 'engage-proposals', subject: `owner-${randomUUID()}`, email: `owner-${randomUUID().slice(0, 8)}@engage-proposals.test`, name: 'other owner' });
    const { orgId: otherOrg } = await createOrg(h.runtime, h.person(stranger), 'Tổ chức khác');
    const conn = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh khác', $4)", [otherOrg, conn, `acct-${randomUUID()}`, stranger]);
    const made = await h.runtime.execute<{ postId: string }>('social.post.create', { body: 'Bài của tổ chức khác', channels: [{ connectionId: conn }] }, { actor: h.person(stranger), orgId: otherOrg });
    const own = await draft('Bài của tổ chức này');
    const { actor } = await h.grant();
    const proposal = await h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [made.postId, own] });
    await h.approve(proposal.proposalId);
    const result = (await h.proposal(proposal.proposalId)).result as { applied?: { posts: number }; skipped?: Array<{ type: string; reason: string; ref: string }> } | null;
    expect(result?.applied?.posts).toBe(1);
    expect(result?.skipped).toContainEqual({ type: 'post', ref: made.postId, reason: 'not_found' });
    expect((await h.q('SELECT 1 FROM ludy_social.post_label WHERE post_id = $1', [made.postId])).rowCount).toBe(0);
    expect(await labelledPosts()).toContain(own);
  });

  it('a pack applied twice for the same occasion reuses the label and the day\'s note and does not label a post twice', async () => {
    today('2027-02-20T05:00:00Z');
    const post = await draft('Bài cho gói thứ hai');
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [post] });
    await h.approve(made.proposalId);
    expect(await count('ludy_social.label WHERE org_id = $1 AND name = $2', [LABEL])).toBe(1);
    expect(await count('ludy_social.calendar_note WHERE org_id = $1 AND title = $2 AND starts_on = $3', [LABEL, DAY])).toBe(1);
    expect(await labelledPosts()).toContain(post);
    const again = await h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [post] });
    await h.approve(again.proposalId);
    expect((await labelledPosts()).filter((id) => id === post)).toHaveLength(1);
    expect(await count('ludy_social.label WHERE org_id = $1 AND name = $2', [LABEL])).toBe(1);
  });

  it('refuses a day that is not the occasion\'s already at the ask (nothing waits that could never run); a rejection does nothing', async () => {
    const { actor } = await h.grant();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: '2027-03-09' })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'tet', on: '2027-03-08' })).rejects.toBeDefined();
    const rejected = await h.propose(actor, TWIN, { occasion: 'vietnam_women_day', on: '2027-10-20', ideas: [{ title: 'Ý tưởng bị từ chối' }] });
    await h.reject(rejected.proposalId);
    await expect(h.approve(rejected.proposalId)).rejects.toBeDefined();
    expect(await count("ludy_social.idea WHERE org_id = $1 AND title = 'Ý tưởng bị từ chối'")).toBe(0);
    expect(await count("ludy_social.label WHERE org_id = $1 AND name = '20/10 2027'")).toBe(0);
  });

  it('bounds the payload at the ask, and only a person\'s approval runs the commands', async () => {
    const { actor } = await h.grant();
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: ids(21) })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, notes: Array.from({ length: 11 }, () => ({ on: DAY, title: 'x' })) })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, ideas: Array.from({ length: 11 }, () => ({ title: 'x' })) })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, ideas: [{ title: 'x'.repeat(201) }] })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, ideas: [{ title: 'dòng một\ndòng hai' }] })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: ['không phải id'] })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, labelName: 'Nhãn tự đặt' })).rejects.toBeDefined();
    await expect(h.propose(actor, TWIN, { occasion: 'christmas', on: DAY })).rejects.toBeDefined();
    const same = randomUUID();
    await expect(h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [same, same] })).rejects.toBeDefined();
    // A person calling the twin, or a grant calling the command, is refused: nothing is written.
    await expect(exec(TWIN, { payload: { occasion: 'women_day', on: DAY } })).rejects.toMatchObject({ status: 403 });
    await expect(h.runtime.execute('social.occasion.pack_apply', { occasion: 'women_day', on: DAY }, { actor, orgId: h.orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('a newer pending pack of the same grant for the same occasion and day replaces the older one, and nothing else', async () => {
    const { actor } = await h.grant();
    const other = await h.grant();
    const old = await h.propose(actor, TWIN, { occasion: 'black_friday', on: '2027-11-26', ideas: [{ title: 'Bản cũ' }] });
    const elsewhere = await h.propose(actor, TWIN, { occasion: 'tet', on: '2027-02-06', ideas: [{ title: 'Dịp khác' }] });
    const others = await h.propose(other.actor, TWIN, { occasion: 'black_friday', on: '2027-11-26', ideas: [{ title: 'Của kết nối khác' }] });
    await pass();
    const fresh = await h.propose(actor, TWIN, { occasion: 'black_friday', on: '2027-11-26', ideas: [{ title: 'Bản mới' }] });
    await pass();
    expect(await status(old.proposalId)).toBe('expired');
    expect(await status(fresh.proposalId)).toBe('pending');
    expect(await status(elsewhere.proposalId)).toBe('pending');
    expect(await status(others.proposalId)).toBe('pending');
    const oldDetail = await h.runtime.query<{ status: string; expiredAfterDays: number | null; supersededBy: string | null }>('kernel.inbox.get', { id: old.proposalId }, { actor: owner(), orgId: h.orgId });
    expect(oldDetail).toMatchObject({ status: 'expired', expiredAfterDays: null, supersededBy: fresh.proposalId });
  });

  it('enforces the 0 to 21-day window (Vietnam\'s day) at approval and direct apply time (#8435)', async () => {
    const post = await draft('Bài kiểm tra cửa sổ thời gian');
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [post] });

    // 22 days before 2027-03-08 in Vietnam (2027-02-14 23:59:59 +07): refused, proposal stays pending, nothing applied.
    today('2027-02-14T16:59:59Z');
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'OCCASION_DATE_INVALID', status: 422 });
    expect(await status(made.proposalId)).toBe('pending');
    expect(await labelledPosts()).not.toContain(post);

    // Day after 2027-03-08 in Vietnam (2027-03-09 00:00:00 +07): refused, proposal stays pending, nothing applied.
    today('2027-03-08T17:00:00Z');
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'OCCASION_DATE_INVALID', status: 422 });
    expect(await status(made.proposalId)).toBe('pending');
    expect(await labelledPosts()).not.toContain(post);

    // Direct call outside the window (a year ahead) is also refused.
    today('2026-03-08T05:00:00Z');
    await expect(exec('social.occasion.pack_apply', { occasion: 'women_day', on: DAY, postIds: [post] })).rejects.toMatchObject({ code: 'OCCASION_DATE_INVALID', status: 422 });

    // Exactly 21 days before in Vietnam (2027-02-15 00:00:00 +07): approval succeeds.
    today('2027-02-14T17:00:00Z');
    await h.approve(made.proposalId);
    expect(await status(made.proposalId)).toBe('executed');
    expect(await labelledPosts()).toContain(post);

    // The occasion day itself at 23:59:59 +07 (away = 0): approval succeeds.
    const onDayPost = await draft('Bài áp dụng đúng ngày lễ');
    const onDay = await h.propose(actor, TWIN, { occasion: 'women_day', on: DAY, postIds: [onDayPost] });
    today('2027-03-08T16:59:59Z');
    await h.approve(onDay.proposalId);
    expect(await status(onDay.proposalId)).toBe('executed');
    expect(await labelledPosts()).toContain(onDayPost);
  });

  it('the card says what the approval would do: posts with canonical state keys, notes and ideas, each with a count (#8435)', async () => {
    const pDraft = await draft('Bài hiện trên thẻ duyệt\nDòng hai của bài');
    const pScheduled = await draft('Bài đã lên lịch');
    const pPublished = await draft('Bài đã đăng');
    const pArchived = await draft('Bài đã lưu trữ');
    await h.q("UPDATE ludy_social.post SET status = 'scheduled' WHERE org_id = $1 AND id = $2", [h.orgId, pScheduled]);
    await h.q("UPDATE ludy_social.post SET status = 'published' WHERE org_id = $1 AND id = $2", [h.orgId, pPublished]);
    await h.q('UPDATE ludy_social.post SET archived_at = now(), archived_by = $3 WHERE org_id = $1 AND id = $2', [h.orgId, pArchived, h.owner]);
    const { actor } = await h.grant();
    const made = await h.propose(actor, TWIN, {
      occasion: 'women_day',
      on: DAY,
      postIds: [pDraft, pScheduled, pPublished, pArchived],
      notes: [{ on: '2027-03-02', title: 'Nhắc đăng bài' }],
      ideas: [{ title: 'Ý tưởng trên thẻ' }],
    });
    const detail = await h.runtime.query<{ engage: { about: Array<{ label: string; value: string }> } | null }>('kernel.inbox.get', { id: made.proposalId }, { actor: owner(), orgId: h.orgId });
    const about = Object.fromEntries((detail.engage?.about ?? []).map((a) => [a.label, a.value]));
    const postLines = (about.packPosts ?? '').split('\n');
    expect(postLines[0]).toBe('4');
    expect(postLines.slice(1).sort()).toEqual([
      '• Bài hiện trên thẻ duyệt Dòng hai của bài [draft]',
      '• Bài đã lên lịch [scheduled]',
      '• Bài đã lưu trữ [archived]',
      '• Bài đã đăng [published]',
    ].sort());
    expect(about.packNotes).toBe('1\n• 2027-03-02: Nhắc đăng bài');
    expect(about.packIdeas).toBe('1\n• Ý tưởng trên thẻ');
  });
});
