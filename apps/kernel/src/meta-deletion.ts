// SPDX-License-Identifier: AGPL-3.0-only
// Meta's data deletion callback, one URL for every Meta connection of the deployment (a Meta app has exactly one callback URL;
// ads plan section 9 #2219, conversations plan CV6 #2305, separate write app #2366). The signed request is checked against each Meta
// app secret the deployment holds (the read Ads app's, the write app's that runs ads, and the Pages, Instagram and Threads apps', which may be one app or
// several), and a verified one is fanned out: the Ads accounts the
// person granted (ludy_ads.deletion_request) and the conversations of the connections they granted
// (ludy_kernel.conversation_deletion_request) each get a request under the same confirmation code. The Meta user id and the body
// are stored nowhere; each side keeps only the keyed hash its connections carry. The worker erases; the status page Meta shows the
// person reads both sides by the code.
import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { platformUserHash } from '@ludy/ad-platform';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { signedRequestHash, verifySignedRequest, type AdsDeletionOutcome } from './ads-deletion.ts';
import { isMetaPreviousSignatureAllowed, type MetaPreviousUntilInput } from './meta-previous-signatures.ts';

// What the conversations side remembers of a signed request to refuse its replay (#5508): a domain-separated HMAC-SHA256,
// keyed with the app secret that verified the request, of its payload part (the text the signature covers byte for byte).
// Neither the Meta user id nor the body is kept.
export const conversationSignedRequestHash = (signedRequest: string, appSecret: string): string =>
  createHmac('sha256', appSecret).update(`ludy.kernel.conversation_deletion.request:${signedRequest.split('.')[1] ?? signedRequest}`).digest('hex');

export interface MetaDeletionApps {
  // The Ads app's secret (and previous secret during/after rotation, #2776), when the Ads module is installed and its app configured.
  ads?: string | undefined;
  adsPrevious?: string | undefined;
  // The secret (and previous secret) of the app that runs ads (the write connection's), when the Ads module is installed and the app configured. It may be the
  // Ads app or a separate one: the hash of a person who granted the write connection is keyed with this secret, and the request is
  // queued under the hash of the secret that verified it (plus its previous secret), so the worker finds the right grant whichever app the person removed.
  adsWrite?: string | undefined;
  adsWritePrevious?: string | undefined;
  // The Pages app's secret (and previous secret, #2776) for the conversations of Facebook Pages and Instagram, when configured.
  conversations?: string | undefined;
  conversationsPrevious?: string | undefined;
  // The Instagram app's secret (and previous secret, #2776) when Instagram has an app of its own (#2212): a person who granted Instagram through it is hashed with it.
  instagram?: string | undefined;
  instagramPrevious?: string | undefined;
  // The Threads app's secret (and previous secret, #2776, #3138): a person who granted Threads is hashed with it, and the Threads app's deletion request is signed with it.
  threads?: string | undefined;
  threadsPrevious?: string | undefined;
  // Whether signed_request signatures created with *_PREVIOUS secrets are accepted during the rotation overlap window (#5969, #6020).
  // Defaults to true when unset; set false or an expiry window (globally or per app; expired or malformed fails closed) to require current-secret
  // signatures while still queuing linked deletion requests under platformUserHash(previous, userId) for pre-rotation connections.
  verifyPreviousSignatures?: boolean | undefined;
  verifyPreviousUntil?: MetaPreviousUntilInput;
  adsVerifyPrevious?: boolean | undefined;
  adsVerifyPreviousUntil?: MetaPreviousUntilInput;
  adsWriteVerifyPrevious?: boolean | undefined;
  adsWriteVerifyPreviousUntil?: MetaPreviousUntilInput;
  conversationsVerifyPrevious?: boolean | undefined;
  conversationsVerifyPreviousUntil?: MetaPreviousUntilInput;
  instagramVerifyPrevious?: boolean | undefined;
  instagramVerifyPreviousUntil?: MetaPreviousUntilInput;
  threadsVerifyPrevious?: boolean | undefined;
  threadsVerifyPreviousUntil?: MetaPreviousUntilInput;
}

// A person's request, verified against every configured app (current and previous secrets) and queued on each side the app serves. With none configured nothing is
// accepted. When an app has a *_PREVIOUS secret configured, an extra linked request is queued under the previous secret's hash so pre-rotation connections are erased
// without changing the worker claim (#2776), while preserving #5508 replay refusal on every secret. The code answered is the primary Ads side's when it has one, else the primary conversations side's.
export async function acceptMetaDeletion(runtime: Runtime, apps: MetaDeletionApps, body: string, now: number = Date.now()): Promise<AdsDeletionOutcome> {
  const signed = new URLSearchParams(body).get('signed_request');
  if (!signed) return { status: 400, code: 'DELETION_MALFORMED' };
  const targets: Array<{ side: 'ads' | 'conversations'; secret: string; userId: string; verified: boolean }> = [];
  // Each app entry checks its current secret first, then its previous secret; when either verifies, both secrets (deduplicated per side)
  // are queued in fixed (current, previous) order so concurrent requests during rotation acquire advisory locks in identical order.
  // Tracking which secret verified `signed` lets the SQL check replay on that verified secret first under the locks so a replayed
  // pre-rotation request never opens a brand-new deletion request under the rotated current secret (#2776).
  const appEntries: Array<{
    side: 'ads' | 'conversations';
    current: string | undefined;
    previous: string | undefined;
    verifyPrevious: boolean | undefined;
    verifyPreviousUntil: MetaPreviousUntilInput;
  }> = [
    { side: 'ads', current: apps.ads, previous: apps.adsPrevious, verifyPrevious: apps.adsVerifyPrevious, verifyPreviousUntil: apps.adsVerifyPreviousUntil },
    { side: 'ads', current: apps.adsWrite, previous: apps.adsWritePrevious, verifyPrevious: apps.adsWriteVerifyPrevious, verifyPreviousUntil: apps.adsWriteVerifyPreviousUntil },
    { side: 'conversations', current: apps.conversations, previous: apps.conversationsPrevious, verifyPrevious: apps.conversationsVerifyPrevious, verifyPreviousUntil: apps.conversationsVerifyPreviousUntil },
    { side: 'conversations', current: apps.instagram, previous: apps.instagramPrevious, verifyPrevious: apps.instagramVerifyPrevious, verifyPreviousUntil: apps.instagramVerifyPreviousUntil },
    { side: 'conversations', current: apps.threads, previous: apps.threadsPrevious, verifyPrevious: apps.threadsVerifyPrevious, verifyPreviousUntil: apps.threadsVerifyPreviousUntil },
  ];
  for (const { side, current, previous, verifyPrevious, verifyPreviousUntil } of appEntries) {
    const currentId = current ? verifySignedRequest(signed, current, now) : null;
    const allowPreviousSig = isMetaPreviousSignatureAllowed({
      verifyPrevious,
      verifyPreviousUntil,
      fallback: apps.verifyPreviousSignatures,
      fallbackUntil: apps.verifyPreviousUntil,
      now,
    });
    const previousId = currentId === null && allowPreviousSig && previous ? verifySignedRequest(signed, previous, now) : null;
    const userId = currentId ?? previousId;
    if (userId === null) continue;
    const verifiedSecret = currentId !== null ? current : previous;
    for (const secret of [current, previous]) {
      if (!secret) continue;
      const isVerified = secret === verifiedSecret;
      const existing = targets.find((t) => t.side === side && t.secret === secret);
      if (existing) {
        existing.verified = existing.verified || isVerified;
        continue;
      }
      targets.push({ side, secret, userId, verified: isVerified });
    }
  }
  if (targets.length === 0) return { status: 401, code: 'DELETION_SIGNATURE' };
  const fresh = randomBytes(16).toString('hex');
  const adsTargets = targets.filter((t) => t.side === 'ads');
  const convTargets = targets.filter((t) => t.side === 'conversations');
  const adsFresh = adsTargets.map((_, i) => (i === 0 ? fresh : randomBytes(16).toString('hex')));
  const adsUserHashes = adsTargets.map((t) => platformUserHash(t.secret, t.userId));
  const adsReqHashes = adsTargets.map((t) => signedRequestHash(signed, t.secret));
  const adsVerified = adsTargets.map((t) => t.verified);
  const convFresh = convTargets.map((_, i) => (i === 0 ? fresh : randomBytes(16).toString('hex')));
  const convUserHashes = convTargets.map((t) => platformUserHash(t.secret, t.userId));
  const convReqHashes = convTargets.map((t) => conversationSignedRequestHash(signed, t.secret));
  const convVerified = convTargets.map((t) => t.verified);
  try {
    // Acquire all advisory locks in fixed (ads -> conversations, current -> previous) order, check replay on verified secrets before
    // enqueuing any unverified sibling, and link all codes in one SQL statement so PostgreSQL's implicit statement transaction rolls back
    // cleanly on link failure without opening a manual transaction (#5508, #2776).
    const code = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ code: string | null; ads_ok: boolean; conv_ok: boolean }>`
        WITH ads_in AS (
          SELECT i, fresh, uhash, rhash, verified
          FROM unnest(${adsFresh}::text[], ${adsUserHashes}::text[], ${adsReqHashes}::text[], ${adsVerified}::boolean[]) WITH ORDINALITY AS t(fresh, uhash, rhash, verified, i)
        ),
        ads_locked AS MATERIALIZED (
          SELECT s.i, ludy_ads.deletion_request_lock(s.uhash) AS ok
          FROM (SELECT i, uhash FROM ads_in ORDER BY i) s
        ),
        conv_in AS (
          SELECT i, fresh, uhash, rhash, verified
          FROM unnest(${convFresh}::text[], ${convUserHashes}::text[], ${convReqHashes}::text[], ${convVerified}::boolean[]) WITH ORDINALITY AS t(fresh, uhash, rhash, verified, i)
          WHERE (SELECT pg_catalog.count(*) FROM ads_locked) >= 0
        ),
        conv_locked AS MATERIALIZED (
          SELECT s.i, ludy_kernel.conversation_deletion_lock(s.uhash) AS ok
          FROM (SELECT i, uhash FROM conv_in ORDER BY i) s
        ),
        ads_replay AS MATERIALIZED (
          SELECT s.i, ludy_ads.deletion_request_replay(s.uhash, s.rhash) AS code
          FROM (SELECT i, uhash, rhash FROM ads_in WHERE verified ORDER BY i) s
          WHERE (SELECT pg_catalog.count(*) FROM conv_locked) >= 0
        ),
        conv_replay AS MATERIALIZED (
          SELECT s.i, ludy_kernel.conversation_deletion_replay(s.uhash, s.rhash) AS code
          FROM (SELECT i, uhash, rhash FROM conv_in WHERE verified ORDER BY i) s
          WHERE (SELECT pg_catalog.count(*) FROM ads_replay) >= 0
        ),
        replayed AS (
          SELECT COALESCE(
            (SELECT code FROM ads_replay WHERE code IS NOT NULL ORDER BY i LIMIT 1),
            (SELECT code FROM conv_replay WHERE code IS NOT NULL ORDER BY i LIMIT 1)
          ) AS code
        ),
        ads_enq AS MATERIALIZED (
          SELECT s.i,
                 ludy_ads.deletion_request_enqueue(s.fresh, s.uhash, s.rhash) AS code
          FROM (SELECT i, fresh, uhash, rhash FROM ads_in WHERE (SELECT code FROM replayed) IS NULL ORDER BY i) s
        ),
        ads_primary AS (
          SELECT code FROM ads_enq WHERE i = 1
        ),
        ads_linked AS MATERIALIZED (
          SELECT e.i, e.code,
                 CASE
                   WHEN e.i > 1 THEN ludy_ads.deletion_request_link_pair((SELECT code FROM ads_primary), e.code)
                   ELSE true
                 END AS ok
          FROM ads_enq e
        ),
        conv_enq AS MATERIALIZED (
          SELECT s.i,
                 ludy_kernel.conversation_deletion_enqueue(s.fresh, s.uhash, s.rhash) AS code
          FROM (SELECT i, fresh, uhash, rhash FROM conv_in WHERE (SELECT code FROM replayed) IS NULL AND (SELECT pg_catalog.count(*) FROM ads_linked) >= 0 ORDER BY i) s
        ),
        conv_primary AS (
          SELECT code FROM conv_enq WHERE i = 1
        ),
        conv_linked AS MATERIALIZED (
          SELECT e.i, e.code,
                 CASE
                   WHEN (SELECT pg_catalog.count(*) FROM ads_primary) > 0 AND e.code <> (SELECT code FROM ads_primary)
                     THEN CASE
                       WHEN ludy_kernel.conversation_deletion_link_if_open(e.code, (SELECT code FROM ads_primary)) THEN true
                       ELSE ludy_ads.deletion_request_link_pair((SELECT code FROM ads_primary), e.code)
                     END
                   WHEN (SELECT pg_catalog.count(*) FROM ads_primary) = 0 AND e.i > 1
                     THEN ludy_kernel.conversation_deletion_link_pair((SELECT code FROM conv_primary), e.code)
                   ELSE true
                 END AS ok
          FROM conv_enq e
        )
        SELECT
          COALESCE((SELECT code FROM replayed), (SELECT code FROM ads_primary), (SELECT code FROM conv_primary)) AS code,
          COALESCE((SELECT pg_catalog.bool_and(ok) FROM ads_linked), true) AS ads_ok,
          COALESCE((SELECT pg_catalog.bool_and(ok) FROM conv_linked), true) AS conv_ok`.execute(db);
      const row = rows[0];
      if (!row?.code || !row.ads_ok || !row.conv_ok) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      return row.code;
    });
    return { status: 200, code };
  } catch (error) {
    // The API login is not trusted with volume: past a table's limit its definer raises configuration_limit_exceeded, which the
    // runtime reports as OVERLOADED; Meta tries again later (an open request is found again by its person, so no row doubles).
    if (error instanceof DomainError && error.code === 'OVERLOADED') return { status: 503, code: 'DELETION_BACKLOG' };
    throw error;
  }
}

export interface MetaDeletionStatus {
  requestedAt: Date;
  completedAt: Date | null;
  accounts: number | null;
  connections: number | null;
}

// What the status page shows for a code: the request is complete when every side (and rotated-secret sibling) that holds it is, and unknown when none does.
export async function metaDeletionStatus(runtime: Runtime, code: string): Promise<MetaDeletionStatus | null> {
  if (!/^[0-9a-f]{32}$/.test(code)) return null;
  return runtime.orgless(async (db) => {
    const seen = new Set<string>([code]);
    const queue: string[] = [code];
    const convByCode = new Map<string, { requested_at: Date; completed_at: Date | null; connections: number | null }>();
    const adsByCode = new Map<string, { requested_at: Date; completed_at: Date | null; accounts: number | null }>();
    // Always asked on both sides, installed or not: an Ads request queued before the module was turned off is still open and nobody finishes it,
    // and rotated-secret siblings on either side share the status family (#2776). Bounded at 50 codes to prevent unbounded traversal.
    while (queue.length > 0) {
      const current = queue.shift() as string;
      const kernel = await sql<{ code: string; requested_at: Date; completed_at: Date | null; connections: number | null; sibling_codes: string[] }>`
        SELECT code, requested_at, completed_at, connections, sibling_codes FROM ludy_kernel.conversation_deletion_family(${current})`.execute(db);
      const ads = await sql<{ code: string; requested_at: Date; completed_at: Date | null; accounts: number | null; sibling_codes: string[] }>`
        SELECT code, requested_at, completed_at, accounts, sibling_codes FROM ludy_ads.deletion_request_family(${current})`.execute(db);
      for (const r of kernel.rows) {
        convByCode.set(r.code, { requested_at: r.requested_at, completed_at: r.completed_at, connections: r.connections });
        for (const s of [r.code, ...r.sibling_codes]) {
          if (!seen.has(s) && seen.size < 50) {
            seen.add(s);
            queue.push(s);
          }
        }
      }
      for (const r of ads.rows) {
        adsByCode.set(r.code, { requested_at: r.requested_at, completed_at: r.completed_at, accounts: r.accounts });
        for (const s of [r.code, ...r.sibling_codes]) {
          if (!seen.has(s) && seen.size < 50) {
            seen.add(s);
            queue.push(s);
          }
        }
      }
    }
    const convRows = [...convByCode.values()];
    const adsRows = [...adsByCode.values()];
    if (convRows.length === 0 && adsRows.length === 0) return null;
    const sides = [...convRows, ...adsRows];
    const requestedAt = sides.map((s) => s.requested_at).sort((x, y) => x.getTime() - y.getTime())[0] as Date;
    const done = sides.every((s) => s.completed_at !== null);
    const completedAt = done ? (sides.map((s) => s.completed_at as Date).sort((x, y) => y.getTime() - x.getTime())[0] as Date) : null;
    return {
      requestedAt,
      completedAt,
      accounts: adsRows.length > 0 ? adsRows.reduce((n, r) => n + (r.accounts ?? 0), 0) : null,
      connections: convRows.length > 0 ? convRows.reduce((n, r) => n + (r.connections ?? 0), 0) : null,
    };
  });
}

// The status page's words, in Vietnamese and English (the person is a Meta user, in any language the app speaks).
export function renderMetaDeletionStatus(status: MetaDeletionStatus | null): string {
  const ads = status !== null && status.accounts !== null;
  const conversations = status !== null && status.connections !== null;
  // Each side that holds the request says what it did; a page for one side keeps that side's own words.
  const adsDone = (status?.accounts ?? 0) > 0;
  const convDone = (status?.connections ?? 0) > 0;
  const text = !status
    ? { vi: 'Không tìm thấy yêu cầu xóa dữ liệu này.', en: 'No such data deletion request was found.' }
    : !status.completedAt
      ? { vi: 'Yêu cầu đã được nhận và đang được xử lý, thường trong vòng một giờ.', en: 'The request was received and is being handled, usually within the hour.' }
      : ads && !conversations
        ? adsDone
          ? {
              vi: 'Số liệu quảng cáo, nhật ký cập nhật và các tài khoản quảng cáo bạn đã cấp quyền cho Ludy đã được xóa, và mã truy cập của chúng đã bị hủy.',
              en: 'The ad figures, update logs and ad accounts you granted to Ludy have been deleted, and their access tokens destroyed.',
            }
          : {
              vi: 'Yêu cầu đã được xử lý: không còn tài khoản quảng cáo nào bạn đã cấp quyền nằm trong Ludy, và quyền chạy quảng cáo bạn đã cấp (nếu có) đã được đóng cùng mã truy cập của nó.',
              en: 'The request has been handled: no ad account you granted is left in Ludy, and any permission to run ads you granted has been closed with its access token.',
            }
        : conversations && !ads
          ? convDone
            ? {
                vi: 'Tin nhắn và bình luận của khách trên các trang bạn đã cấp quyền cho Ludy đã được xóa, và mã truy cập của các trang đó đã bị hủy.',
                en: 'The customers\u2019 messages and comments on the pages you granted to Ludy have been deleted, and the pages\u2019 access tokens destroyed.',
              }
            : {
                vi: 'Yêu cầu đã được xử lý: Ludy không tìm thấy trang nào được liên kết với tài khoản của bạn. Nếu bạn đã kết nối một trang cho một tổ chức, hãy nhờ chủ sở hữu tổ chức xóa dữ liệu hội thoại hoặc ngắt kết nối trang đó.',
                en: 'The request has been handled: Ludy found no page linked to your account. If you connected a page for an organization, ask its owner to erase the conversation data or disconnect the page.',
              }
          : adsDone && convDone
            ? {
                vi: 'Dữ liệu bạn đã cấp quyền cho Ludy đã được xóa: số liệu quảng cáo và tài khoản quảng cáo, tin nhắn và bình luận của khách trên các trang đã kết nối, và mã truy cập của chúng đã bị hủy.',
                en: 'The data you granted to Ludy has been deleted: ad figures and ad accounts, customers\u2019 messages and comments on the connected pages, and their access tokens destroyed.',
              }
            : adsDone
              ? { vi: 'Số liệu quảng cáo, nhật ký cập nhật và các tài khoản quảng cáo bạn đã cấp quyền cho Ludy đã được xóa, và mã truy cập của chúng đã bị hủy.', en: 'The ad figures, update logs and ad accounts you granted to Ludy have been deleted, and their access tokens destroyed.' }
              : convDone
                ? { vi: 'Tin nhắn và bình luận của khách trên các trang bạn đã cấp quyền cho Ludy đã được xóa, và mã truy cập của các trang đó đã bị hủy.', en: 'The customers\u2019 messages and comments on the pages you granted to Ludy have been deleted, and the pages\u2019 access tokens destroyed.' }
            : {
                vi: 'Yêu cầu đã được xử lý: Ludy không tìm thấy tài khoản quảng cáo hay trang nào được liên kết với tài khoản của bạn. Nếu bạn đã kết nối một trang cho một tổ chức, hãy nhờ chủ sở hữu tổ chức xóa dữ liệu hội thoại hoặc ngắt kết nối trang đó.',
                en: 'The request has been handled: Ludy found no ad account or page linked to your account. If you connected a page for an organization, ask its owner to erase the conversation data or disconnect the page.',
              };
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Ludy</title></head><body><p>${text.vi}</p><p lang="en">${text.en}</p></body></html>`;
}
