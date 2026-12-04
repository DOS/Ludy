// Correcting a published post's text (#1223): which channels and posts take an edit, where an edit stands, and the
// revision its call keys stay named by.
import { describe, expect, it } from 'vitest';
import { EDIT_READY, PROVIDERS, editRefusal } from '../src/domain/channels.ts';
import { callRevision, publishCallKey } from '../src/domain/publish.ts';
import { EDIT_STALE_MS, editState } from '../src/edit-published.ts';

describe('EDIT_READY and editRefusal (#1223)', () => {
  it('names the channels whose adapter edits, and refuses the rest as the issue lists them', () => {
    // YouTube, Google Business and WordPress joined with #1474; Pinterest stays out.
    expect([...EDIT_READY].sort()).toEqual(['discord', 'facebook_page', 'google_business', 'linkedin', 'linkedin_page', 'mastodon', 'sandbox', 'telegram', 'wordpress', 'youtube', 'zalo_oa']);
    for (const provider of ['instagram', 'threads', 'bluesky', 'x', 'tiktok', 'pinterest']) {
      expect(editRefusal(provider, {}, [])).toBe('provider');
    }
    expect(editRefusal('myspace', {}, [])).toBe('provider');
    // Every provider is either ready or refused, none forgotten.
    for (const provider of PROVIDERS) expect(editRefusal(provider, {}, []) === null).toBe(EDIT_READY.has(provider));
  });

  it('refuses a poll, a Story or a Reel, a Facebook video and a Zalo video article, on a channel that edits', () => {
    expect(editRefusal('telegram', { poll: { options: ['Có', 'Không'] } }, [])).toBe('poll');
    expect(editRefusal('linkedin', { poll: { question: 'Bạn chọn?', options: ['A', 'B'] } }, [])).toBe('poll');
    expect(editRefusal('facebook_page', { postType: 'story' }, ['image'])).toBe('post_type');
    expect(editRefusal('facebook_page', { postType: 'reel' }, ['video'])).toBe('post_type');
    expect(editRefusal('facebook_page', {}, ['video'])).toBe('video');
    // A Zalo video article (#1429, #1430): its update needs the video_id, which Ludy does not keep. An article of
    // images is corrected.
    expect(editRefusal('zalo_oa', {}, ['video'])).toBe('video');
    expect(editRefusal('zalo_oa', {}, ['image', 'image'])).toBeNull();
    // A video elsewhere keeps its text as a caption the edit reaches.
    expect(editRefusal('telegram', {}, ['video'])).toBeNull();
    expect(editRefusal('facebook_page', {}, ['image', 'image'])).toBeNull();
    expect(editRefusal('discord', { discord: { forum: true } }, [])).toBeNull();
  });

  it('takes any YouTube video, a Short included, and refuses a WordPress draft or a post pending review (#1474)', () => {
    // No YouTube rule of its own: a Short's or any video's title and description can be edited.
    expect(editRefusal('youtube', {}, ['video'])).toBeNull();
    expect(editRefusal('youtube', { postType: 'feed' }, ['video'])).toBeNull();
    expect(editRefusal('youtube', { privacy: 'unlisted', tags: ['bánh mì'], categoryId: '26' }, ['video'])).toBeNull();
    expect(editRefusal('google_business', { gbp: { topic: 'OFFER', cta: 'SHOP' } }, ['image'])).toBeNull();
    expect(editRefusal('wordpress', {}, ['image', 'image'])).toBeNull();
    expect(editRefusal('wordpress', { wordpress: { status: 'publish', tags: ['phở'] } }, [])).toBeNull();
    expect(editRefusal('wordpress', { wordpress: { status: 'draft' } }, [])).toBe('draft');
    expect(editRefusal('wordpress', { wordpress: { status: 'pending' } }, [])).toBe('draft');
  });
});

describe('editState (#1223)', () => {
  const asked = new Date('2026-10-23T10:00:00Z');
  const at = (ms: number) => new Date(asked.getTime() + ms);
  const call = (state: 'started' | 'succeeded' | 'failed' | 'ambiguous', startedAt: Date, error: string | null = null) => ({ key: 'k', state, external_ref: null, error_code: error, started_at: startedAt });

  it('is null without an edit, pending until its job calls, and failed when the job never ran', () => {
    expect(editState([], { edit_state: null, edit_requested_at: null }, asked)).toBeNull();
    expect(editState([], { edit_state: 'pending', edit_requested_at: asked }, at(1000))).toEqual({ state: 'pending', code: null });
    expect(editState([], { edit_state: 'pending', edit_requested_at: asked }, at(EDIT_STALE_MS + 1))).toEqual({ state: 'failed', code: 'EDIT_NOT_RUN' });
    // A call of an earlier ask is not this ask's.
    expect(editState([call('failed', at(-60_000), 'OLD')], { edit_state: 'pending', edit_requested_at: asked }, at(1000))).toEqual({ state: 'pending', code: null });
  });

  it('is pending while the call is on its way, unclear once it went quiet, and says why it failed', () => {
    expect(editState([call('started', at(10))], { edit_state: 'pending', edit_requested_at: asked }, at(1000))).toEqual({ state: 'pending', code: null });
    expect(editState([call('started', at(10))], { edit_state: 'pending', edit_requested_at: asked }, at(EDIT_STALE_MS + 100))).toEqual({ state: 'unknown', code: 'OUTCOME_UNKNOWN' });
    expect(editState([call('failed', at(10), 'TELEGRAM_CANNOT_EDIT')], { edit_state: 'failed', edit_requested_at: asked }, at(1000))).toEqual({ state: 'failed', code: 'TELEGRAM_CANNOT_EDIT' });
    expect(editState([call('failed', at(10), 'MEDIA_URL_UNAVAILABLE')], { edit_state: 'pending', edit_requested_at: asked, edit_error_code: null }, at(1000))).toEqual({ state: 'pending', code: null });
    expect(editState([call('failed', at(10), 'MEDIA_URL_UNAVAILABLE')], { edit_state: 'pending', edit_requested_at: asked, edit_error_code: null }, at(EDIT_STALE_MS + 100))).toEqual({ state: 'failed', code: 'MEDIA_URL_UNAVAILABLE' });
    expect(editState([call('ambiguous', at(10), 'TIMEOUT')], { edit_state: 'unknown', edit_requested_at: asked }, at(1000))).toEqual({ state: 'unknown', code: 'TIMEOUT' });
  });

  it('uses edit_requested_at cutoff for failed transient retries in the window before started_at + EDIT_STALE_MS (#5848)', () => {
    const lateRetry = call('failed', at(EDIT_STALE_MS - 30_000), 'MEDIA_URL_UNAVAILABLE');
    const pending = { edit_state: 'pending', edit_requested_at: asked, edit_error_code: null };
    // Still within edit_requested_at + EDIT_STALE_MS at exact boundary.
    expect(editState([lateRetry], pending, at(EDIT_STALE_MS))).toEqual({ state: 'pending', code: null });
    // Past edit_requested_at + EDIT_STALE_MS, before lateRetry.started_at + EDIT_STALE_MS: failed, matching editBegin/editRecord.
    expect(editState([lateRetry], pending, at(EDIT_STALE_MS + 1))).toEqual({ state: 'failed', code: 'MEDIA_URL_UNAVAILABLE' });
    // Falls back to EDIT_NOT_RUN when neither variant nor call has an error code.
    expect(editState([call('failed', at(EDIT_STALE_MS - 30_000), null)], pending, at(EDIT_STALE_MS + 1))).toEqual({ state: 'failed', code: 'EDIT_NOT_RUN' });
    // A late retry still in-flight ('started') stays pending until its own started_at + EDIT_STALE_MS elapses.
    const inFlightLateRetry = call('started', at(EDIT_STALE_MS - 30_000));
    expect(editState([inFlightLateRetry], pending, at(EDIT_STALE_MS + 1))).toEqual({ state: 'pending', code: null });
    expect(editState([inFlightLateRetry], pending, at(2 * EDIT_STALE_MS - 30_000 + 1))).toEqual({ state: 'unknown', code: 'OUTCOME_UNKNOWN' });
  });
});

describe('callRevision (#1223)', () => {
  it('names the calls of a published variant by the revision it went out under, whatever its revision became', () => {
    expect(callRevision({ revision: 1, published_revision: null })).toBe(1);
    expect(callRevision({ revision: 3, published_revision: 1 })).toBe(1);
    expect(publishCallKey('v1', callRevision({ revision: 3, published_revision: 1 }), 1, 'comment')).toBe('social.publish:v1:1:1:comment');
  });
});
