// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep for OSS-safe social listening monitors (#9894 Slice 2).
// RSS sources reuse readFeedOnce (guardedFetch SSRF protection + crove-extract XML sandbox, zero XML parsing in kernel).
// Owned-mention sources scan recent inbound public comment_thread messages and link conversation_id back to Inbox.
import { sql } from 'kysely';
import type { ExtractClient } from '@ludy/extract-contract';
import type { Db } from '@ludy/db';
import type { guardedFetch, Runtime } from '@ludy/kernel-runtime';
import type { ListeningMonitorRunResult, ListeningMonitorSource } from '@ludy/mod-social';
import { readFeedOnce } from './feeds.ts';

const LISTENING_LIMIT = 50;
const LISTENING_BATCHES = 8;
const WORKER_ACTOR = { type: 'system' as const, component: 'social.listening' };

export interface SocialListeningWorkerDeps {
  runtime: Runtime;
  workerDb: Db;
  extract: ExtractClient;
  // Tests only.
  fetch?: typeof guardedFetch;
}

export interface SocialListeningSweepResult {
  rssInserted: number;
  ownedInserted: number;
  urgent: number;
}

export async function sweepSocialListening(deps: SocialListeningWorkerDeps): Promise<SocialListeningSweepResult> {
  const totals: SocialListeningSweepResult = { rssInserted: 0, ownedInserted: 0, urgent: 0 };
  if (!deps.runtime.installed('social')) return totals;

  // 1. Poll due public RSS / News listening sources.
  // If the extract sandbox is temporarily unreachable, abort the RSS pass cleanly (without counting feed failures)
  // and proceed directly to owned_mentions scanning.
  const seenRss = new Set<string>();
  let extractDown = false;
  for (let batch = 0; batch < LISTENING_BATCHES && !extractDown; batch++) {
    const { rows } = await sql<{ org_id: string; source_id: string }>`
      SELECT org_id, source_id FROM ludy_social.listening_sources_due('rss', ${LISTENING_LIMIT}::int)`.execute(deps.workerDb);
    const fresh = rows.filter((r) => !seenRss.has(r.source_id));
    for (const row of fresh) {
      seenRss.add(row.source_id);
      const res = await pollRssSource(deps, row);
      if (res.extractDown) {
        extractDown = true;
        break;
      }
      totals.rssInserted += res.inserted;
      totals.urgent += res.urgent;
    }
    if (rows.length < LISTENING_LIMIT || fresh.length === 0) break;
  }

  // 2. Scan due owned-channel public mention sources.
  const seenOwned = new Set<string>();
  for (let batch = 0; batch < LISTENING_BATCHES; batch++) {
    const { rows } = await sql<{ org_id: string; source_id: string }>`
      SELECT org_id, source_id FROM ludy_social.listening_sources_due('owned_mentions', ${LISTENING_LIMIT}::int)`.execute(deps.workerDb);
    const fresh = rows.filter((r) => !seenOwned.has(r.source_id));
    for (const row of fresh) {
      seenOwned.add(row.source_id);
      const res = await scanOwnedSource(deps, row);
      totals.ownedInserted += res.inserted;
      totals.urgent += res.urgent;
    }
    if (rows.length < LISTENING_LIMIT || fresh.length === 0) break;
  }

  return totals;
}

async function pollRssSource(
  deps: SocialListeningWorkerDeps,
  row: { org_id: string; source_id: string },
): Promise<{ inserted: number; urgent: number; extractDown: boolean }> {
  try {
    const source = await deps.runtime.query<ListeningMonitorSource | null>(
      'social.listening.source.load_for_worker',
      { sourceId: row.source_id },
      { actor: WORKER_ACTOR, orgId: row.org_id },
    );
    if (!source || source.kind !== 'rss' || !source.feedUrl) return { inserted: 0, urgent: 0, extractDown: false };
    const result = await readFeedOnce(deps, source.feedUrl);
    // Extract service unreachable: leave source unpenalized and pause RSS polling for this sweep.
    if (!result) return { inserted: 0, urgent: 0, extractDown: true };
    const done = await deps.runtime.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, result },
      { actor: WORKER_ACTOR, orgId: row.org_id },
    );
    return { inserted: done.inserted, urgent: done.urgent, extractDown: false };
  } catch (error) {
    console.warn(`[social-listening] rss ${row.source_id.slice(0, 8)}`, error instanceof Error ? error.message : error);
    return { inserted: 0, urgent: 0, extractDown: false };
  }
}

async function scanOwnedSource(
  deps: SocialListeningWorkerDeps,
  row: { org_id: string; source_id: string },
): Promise<{ inserted: number; urgent: number }> {
  try {
    const done = await deps.runtime.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: row.source_id },
      { actor: WORKER_ACTOR, orgId: row.org_id },
    );
    return { inserted: done.inserted, urgent: done.urgent };
  } catch (error) {
    console.warn(`[social-listening] owned ${row.source_id.slice(0, 8)}`, error instanceof Error ? error.message : error);
    return { inserted: 0, urgent: 0 };
  }
}
