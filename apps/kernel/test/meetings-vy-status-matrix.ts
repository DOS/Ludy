// SPDX-License-Identifier: AGPL-3.0-only
// What the status of a Vy box of Meetings says (#7669, as the title test of #7380 checks it): the box is live for the recorder, and off with no model or no meter, with the deployment's switch off, `forbidden` without vy.use,
// `paused` with a kill switch of the module, `budget` with a spent budget of the org, and the model is never called. A support function for the DB tests of the boxes, not a test of its own.
import { expect } from 'vitest';
import type { MeetingSummaryDeps } from '../src/member-vy-ports.ts';

interface VyStatus {
  meetingId: string;
  enabled: boolean;
  reason: string | null;
}

export async function expectVyStatusReasons(c: {
  status: (over: Partial<MeetingSummaryDeps>) => Promise<VyStatus>;
  meetingId: string;
  orgId: string;
  ownerId: string;
  setVyUse: (allowed: boolean | null) => Promise<unknown>;
  sql: (text: string, params?: unknown[]) => Promise<unknown>;
  setSummaryEnabled: (on: boolean) => void;
  modelCalls: () => number;
}): Promise<void> {
  const calls = c.modelCalls();
  const is = (enabled: boolean, reason: string | null): VyStatus => ({ meetingId: c.meetingId, enabled, reason });
  expect(await c.status({})).toEqual(is(true, null));
  expect(await c.status({ model: null })).toEqual(is(false, 'off'));
  expect(await c.status({ meter: () => null })).toEqual(is(false, 'off'));

  c.setSummaryEnabled(false);
  try {
    expect(await c.status({})).toEqual(is(false, 'off'));
  } finally {
    c.setSummaryEnabled(true);
  }

  await c.setVyUse(false);
  try {
    expect(await c.status({})).toEqual(is(false, 'forbidden'));
  } finally {
    await c.setVyUse(null);
  }

  await c.sql(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'meetings', $2)`, [c.orgId, c.ownerId]);
  try {
    expect(await c.status({})).toEqual(is(false, 'paused'));
  } finally {
    await c.sql(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [c.orgId, c.ownerId]);
  }

  await c.sql(`INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', 0, 80, true, $2)`, [c.orgId, c.ownerId]);
  try {
    expect(await c.status({})).toEqual(is(false, 'budget'));
  } finally {
    await c.sql(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'org' AND target = '*'`, [c.orgId]);
  }
  expect(await c.status({})).toEqual(is(true, null));
  expect(c.modelCalls()).toBe(calls);
}

// The click agrees with the box when the AI is paused or spent (#7669): a kill switch of the module and a spent budget of the org each give the calm failed answer with the fixed code, before any model call.
export async function expectCalmFailedClicks(c: {
  click: () => Promise<unknown>;
  failed: unknown;
  orgId: string;
  ownerId: string;
  sql: (text: string, params?: unknown[]) => Promise<unknown>;
  modelCalls: () => number;
}): Promise<void> {
  const calls = c.modelCalls();
  await c.sql(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'meetings', $2)`, [c.orgId, c.ownerId]);
  try {
    expect(await c.click()).toEqual(c.failed);
  } finally {
    await c.sql(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [c.orgId, c.ownerId]);
  }
  await c.sql(`INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', 0, 80, true, $2)`, [c.orgId, c.ownerId]);
  try {
    expect(await c.click()).toEqual(c.failed);
  } finally {
    await c.sql(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'org' AND target = '*'`, [c.orgId]);
  }
  expect(c.modelCalls()).toBe(calls);
}
